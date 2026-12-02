/**
 * Passkey helpers. A passkey is a P-256 key pair that lives in the phone's
 * secure hardware. Solana's secp256r1 check wants the public key compressed
 * (33 bytes) and the signature as 64 bytes with a "low" S value; browsers
 * give an SPKI public key and a DER signature, so these convert.
 */
import { p256 } from '@noble/curves/nist.js';

/** SPKI (from `getPublicKey()` at registration) → 33-byte compressed key. */
export function compressedFromSpki(spki: Uint8Array): Uint8Array {
	// A P-256 SPKI ends with the 65-byte uncompressed point.
	const point = spki.subarray(spki.length - 65);
	if (point[0] !== 0x04) throw new Error('Not a P-256 passkey');
	return p256.Point.fromBytes(point).toBytes(true);
}

/** DER signature (from an assertion) → 64 bytes r‖s, with low S. */
export function compactLowS(der: Uint8Array): Uint8Array {
	const sig = p256.Signature.fromBytes(der, 'der');
	const n = p256.Point.CURVE().n;
	const s = sig.s > n / 2n ? n - sig.s : sig.s;
	return new p256.Signature(sig.r, s).toBytes('compact');
}
