/** Sending and confirming Solana transactions, by polling (public RPCs often refuse WebSockets). */
import {
	type Connection,
	type Keypair,
	type PublicKey,
	Transaction,
	type TransactionInstruction,
} from '@solana/web3.js';

export async function confirm(
	connection: Connection,
	signature: string,
	commitment: 'confirmed' | 'finalized',
	lastValidBlockHeight?: number,
): Promise<void> {
	for (;;) {
		const { value } = await connection.getSignatureStatuses([signature]);
		const status = value[0];
		if (status?.err) {
			const tx = await connection.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
			const logs = tx?.meta?.logMessages?.join('\n') ?? '';
			throw new Error(`Transaction ${signature} failed: ${JSON.stringify(status.err)}\n${logs}`);
		}
		const reached =
			status?.confirmationStatus === 'finalized' ||
			(commitment === 'confirmed' && status?.confirmationStatus === 'confirmed');
		if (reached) return;
		if (
			lastValidBlockHeight !== undefined &&
			status === null &&
			(await connection.getBlockHeight('confirmed')) > lastValidBlockHeight
		) {
			throw new Error(`Transaction ${signature} expired before it landed`);
		}
		await new Promise((r) => setTimeout(r, 1000));
	}
}

/** Build, sign and send a transaction the fee payer pays for. */
export async function send(
	connection: Connection,
	feePayer: Keypair,
	instructions: TransactionInstruction[],
	signers: Keypair[] = [],
	commitment: 'confirmed' | 'finalized' = 'confirmed',
): Promise<string> {
	const tx = new Transaction().add(...instructions);
	const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
	tx.recentBlockhash = blockhash;
	tx.feePayer = feePayer.publicKey;
	tx.sign(feePayer, ...signers);
	const signature = await connection.sendRawTransaction(tx.serialize(), { preflightCommitment: 'confirmed' });
	await confirm(connection, signature, commitment, lastValidBlockHeight);
	return signature;
}

/** Read an account's data, or null. */
export async function accountData(connection: Connection, address: PublicKey): Promise<Buffer | null> {
	const info = await connection.getAccountInfo(address, 'confirmed');
	return info?.data ?? null;
}
