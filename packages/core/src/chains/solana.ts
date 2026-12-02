/**
 * Solana: addresses, the transfer message the rules program builds, and
 * the signed transaction.
 */
import bs58 from 'bs58';

export const SOLANA_DEVNET_RPC = 'https://api.devnet.solana.com';

export function solanaAddress(publicKey: Uint8Array): string {
	return bs58.encode(publicKey);
}

/** The 32 bytes of a Solana address, or an error in plain words. */
export function parseSolanaAddress(address: string): Uint8Array {
	let bytes: Uint8Array;
	try {
		bytes = bs58.decode(address.trim());
	} catch {
		throw new Error('This is not a Solana address');
	}
	if (bytes.length !== 32) throw new Error('This is not a Solana address');
	return bytes;
}

/**
 * The same bytes the rules program builds in `messages::solana_transfer_message`:
 * a legacy message with one System Program transfer, paid for by `from`.
 */
export function solanaTransferMessage(
	from: Uint8Array,
	to: Uint8Array,
	lamports: bigint,
	recentBlockhash: Uint8Array,
): Uint8Array {
	const m: number[] = [1, 0, 1, 3, ...from, ...to, ...new Uint8Array(32), ...recentBlockhash];
	m.push(1, 2, 2, 0, 1, 12);
	const data = new DataView(new ArrayBuffer(12));
	data.setUint32(0, 2, true);
	data.setBigUint64(4, lamports, true);
	m.push(...new Uint8Array(data.buffer));
	return Uint8Array.from(m);
}

/** A transaction with one signature: [1, signature, message]. */
export function solanaSignedTransaction(message: Uint8Array, signature: Uint8Array): Uint8Array {
	if (signature.length !== 64) throw new Error('an Ed25519 signature is 64 bytes');
	return Uint8Array.from([1, ...signature, ...message]);
}

export function solanaExplorerUrl(signature: string, kind: 'tx' | 'address' = 'tx'): string {
	return `https://explorer.solana.com/${kind}/${signature}?cluster=devnet`;
}
