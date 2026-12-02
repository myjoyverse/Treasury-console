/**
 * The backend's connection to the ika network, through the pre-alpha SDK.
 *
 * The devnet pre-alpha is a mock network: one backend holds an ordinary key
 * for every dWallet and can sign anything. The SDK runs in mock mode
 * (`withMockCryptography`), which skips the user's half of 2PC-MPC and keeps
 * every other check. Nothing here is secure.
 *
 * Everything below uses only functions the SDK documents: IkaClient,
 * IkaTransaction, UserShareEncryptionKeys, requestDWalletDKG,
 * acceptEncryptedUserShare, waitForDWallet, requestGlobalPresign,
 * requestSign, waitForSignature, getRequestPublicKey.
 */
import { withMockCryptography } from '@ika.xyz/pre-alpha-core/mock';
import { DWalletGrpcClient } from '@ika.xyz/pre-alpha-core/web';
import { dwalletCoordinatorPda, readDWalletCoordinator } from '@ika.xyz/pre-alpha-solana';
import {
	Curve,
	Hash,
	IkaClient,
	IkaTransaction,
	PresignExpiredWithTheEpoch,
	SignatureAlgorithm,
	UserShareEncryptionKeys,
} from '@ika.xyz/pre-alpha-solana/web3';
import type { DWallet } from '@ika.xyz/pre-alpha-solana/web3';
import { type Connection, type Keypair, PublicKey, Transaction } from '@solana/web3.js';

import { confirm } from './solana.ts';

export { Curve };
export type { DWallet };

export const NETWORK_WAIT = { timeout: 300_000, interval: 2_000 };

export const SCHEMES = {
	solana: { signatureAlgorithm: SignatureAlgorithm.EdDSA, hashScheme: Hash.SHA512, curve: Curve.ED25519 },
	ethereum: { signatureAlgorithm: SignatureAlgorithm.ECDSASecp256k1, hashScheme: Hash.KECCAK256, curve: Curve.SECP256K1 },
	bitcoin: { signatureAlgorithm: SignatureAlgorithm.ECDSASecp256k1, hashScheme: Hash.DoubleSHA256, curve: Curve.SECP256K1 },
} as const;

export interface Ika {
	client: IkaClient;
	ikaProgramId: PublicKey;
	coordinator: PublicKey;
	/** The user keys for each curve, all from one root seed. */
	keys: Record<'ED25519' | 'SECP256K1', UserShareEncryptionKeys>;
	/** The request key every voucher names. */
	requestPublicKey: Uint8Array;
	close(): void;
}

export async function connectIka(
	connection: Connection,
	ikaProgramId: PublicKey,
	grpcUrl: string,
	rootSeed: Uint8Array,
): Promise<Ika> {
	const grpc = new DWalletGrpcClient(grpcUrl);
	const coordinator = new PublicKey(dwalletCoordinatorPda(ikaProgramId.toBytes()).address);
	const account = await connection.getAccountInfo(coordinator, 'confirmed');
	const decoded = account === null ? null : readDWalletCoordinator(account.data);
	if (decoded === null) {
		throw new Error(
			`The ika program ${ikaProgramId.toBase58()} has no coordinator on this cluster. ` +
				'The pre-alpha may have moved: check IKA_PROGRAM_ID against the ika-pre-alpha README.',
		);
	}
	const networkKey = Uint8Array.from(await grpc.latestNetworkKeyId());
	const client = new IkaClient(
		withMockCryptography({
			connection,
			grpc,
			config: {
				network: { custom: { networkPublicKeys: [networkKey] } },
				programId: ikaProgramId,
				chainNumber: decoded.chainNumber,
				networkValue: decoded.network,
			},
		}),
	);
	await client.initialize(Curve.ED25519);
	const keys = {
		ED25519: await UserShareEncryptionKeys.fromRootSeedKey(rootSeed, Curve.ED25519),
		SECP256K1: await UserShareEncryptionKeys.fromRootSeedKey(rootSeed, Curve.SECP256K1),
	};
	const requestPublicKey = Uint8Array.from(await client.getRequestPublicKey(keys.ED25519));
	return { client, ikaProgramId, coordinator, keys, requestPublicKey, close: () => grpc.close() };
}

/** Send one transaction built with the SDK, signed by `wallet`, and wait for finalized. */
export async function sendIkaTx<T>(
	ika: Ika,
	connection: Connection,
	wallet: Keypair,
	curve: 'ED25519' | 'SECP256K1',
	build: (ikaTx: IkaTransaction) => Promise<T> | T,
): Promise<T> {
	const transaction = new Transaction();
	const ikaTx = new IkaTransaction({
		ikaClient: ika.client,
		transaction,
		owner: wallet.publicKey,
		userShareEncryptionKeys: ika.keys[curve],
	});
	const built = await build(ikaTx);
	const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
	transaction.recentBlockhash = blockhash;
	transaction.feePayer = wallet.publicKey;
	transaction.sign(wallet, ...ikaTx.signers);
	const signature = await connection.sendRawTransaction(transaction.serialize(), {
		preflightCommitment: 'confirmed',
	});
	await confirm(connection, signature, 'finalized', lastValidBlockHeight);
	return built;
}

/**
 * Once per root seed: register the encryption key for each curve, and open
 * the request key's gas deposit. Skips what is already on chain, so a
 * re-run after a partial setup continues.
 */
export async function prepareUser(
	ika: Ika,
	connection: Connection,
	wallet: Keypair,
	done: { registered: string[]; deposit: boolean },
	save: () => void,
): Promise<void> {
	for (const curve of ['ED25519', 'SECP256K1'] as const) {
		if (done.registered.includes(curve)) continue;
		await sendIkaTx(ika, connection, wallet, curve, (tx) => tx.registerEncryptionKey({ curve: Curve[curve] }));
		done.registered.push(curve);
		save();
	}
	if (!done.deposit) {
		await sendIkaTx(ika, connection, wallet, 'ED25519', (tx) => tx.createGasDeposit());
		done.deposit = true;
		save();
	}
}

/** Create a dWallet owned by `wallet`, accept its share, and wait until it is active. */
export async function createDWallet(
	ika: Ika,
	connection: Connection,
	wallet: Keypair,
	curve: 'ED25519' | 'SECP256K1',
): Promise<{ dWallet: DWallet; address: PublicKey }> {
	const { dWallet } = await ika.client.requestDWalletDKG({
		curve: Curve[curve],
		userShareEncryptionKeys: ika.keys[curve],
		owner: wallet.publicKey,
	});
	await sendIkaTx(ika, connection, wallet, curve, (tx) => tx.acceptEncryptedUserShare({ dWallet }));
	const address = await ika.client.waitForDWallet(dWallet, NETWORK_WAIT);
	return { dWallet, address: new PublicKey(address) };
}

/** Hand a dWallet to the rules program's CPI authority. */
export async function transferDWallet(
	ika: Ika,
	connection: Connection,
	wallet: Keypair,
	curve: 'ED25519' | 'SECP256K1',
	dWallet: DWallet,
	newOwner: PublicKey,
): Promise<void> {
	await sendIkaTx(ika, connection, wallet, curve, (tx) => tx.transferDWallet({ dWallet, newOwner }));
}

/**
 * Ask the network to sign `message` under a voucher the rules program
 * issued. The network reads the voucher on Solana itself and refuses a
 * request it does not allow. Returns the signature the SDK checked against
 * the dWallet's public key.
 */
export async function signWithVoucher(
	ika: Ika,
	chain: keyof typeof SCHEMES,
	dWallet: DWallet,
	voucher: PublicKey,
	message: Uint8Array,
): Promise<Uint8Array> {
	const { signatureAlgorithm, hashScheme, curve } = SCHEMES[chain];
	const keys = ika.keys[curve];
	const presign = () => ika.client.requestGlobalPresign({ curve, signatureAlgorithm, userShareEncryptionKeys: keys });
	const sign = async (p: Awaited<ReturnType<typeof presign>>) =>
		ika.client.requestSign({
			dWallet,
			presign: p,
			signatureVoucherId: voucher,
			message,
			signatureAlgorithm,
			hashScheme,
			userShareEncryptionKeys: keys,
		});
	const signature = await sign(await presign()).catch(async (error: unknown) => {
		if (!(error instanceof PresignExpiredWithTheEpoch)) throw error;
		return sign(await presign());
	});
	return Uint8Array.from(signature);
}

// ── Keeping dWallets between runs ──
// The SDK's DWallet holds byte arrays and big integers. These two functions
// write it as JSON and read it back. The file is git-ignored.

export function dWalletToJson(d: DWallet): string {
	return JSON.stringify(d, (_k, v) => {
		if (v instanceof Uint8Array) return { $u8: Buffer.from(v).toString('base64') };
		if (typeof v === 'bigint') return { $big: v.toString() };
		return v;
	});
}

export function dWalletFromJson(text: string): DWallet {
	return JSON.parse(text, (_k, v) => {
		if (v && typeof v === 'object' && typeof v.$u8 === 'string') return Uint8Array.from(Buffer.from(v.$u8, 'base64'));
		if (v && typeof v === 'object' && typeof v.$big === 'string') return BigInt(v.$big);
		return v;
	}) as DWallet;
}
