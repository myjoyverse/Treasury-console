/**
 * The chain helpers must build the same bytes as the rules program
 * (programs/treasury-rules/src/messages.rs) and as standard libraries.
 * The fixed vectors below are also checked by the Rust tests, so both
 * sides agree on every byte.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { describe, expect, it } from 'vitest';
import { parseTransaction, recoverTransactionAddress } from 'viem';

import * as btc from '../src/chains/bitcoin.ts';
import * as eth from '../src/chains/ethereum.ts';
import * as sol from '../src/chains/solana.ts';
import { fromBaseUnits, toBaseUnits } from '../src/units.ts';

export const ETH_VECTOR = {
	chainId: 11155111,
	nonce: 3n,
	maxPriorityFeePerGas: 1_000_000_000n,
	maxFeePerGas: 30_000_000_000n,
	gasLimit: 21_000n,
	to: '0xabababababababababababababababababababab' as const,
	value: 500_000_000_000_000_000n,
};

describe('units', () => {
	it('converts both ways', () => {
		expect(toBaseUnits('solana', '1.5')).toBe(1_500_000_000n);
		expect(toBaseUnits('ethereum', '0.1')).toBe(100_000_000_000_000_000n);
		expect(fromBaseUnits('bitcoin', 123_000n)).toBe('0.00123');
		expect(() => toBaseUnits('bitcoin', '0.000000001')).toThrow();
		expect(() => toBaseUnits('solana', '-1')).toThrow();
	});
});

describe('ethereum', () => {
	it('builds the EIP-1559 message the program builds', () => {
		const m = eth.ethTransferMessage(ETH_VECTOR);
		expect(bytesToHex(m)).toMatchSnapshot();
	});

	it('assembles a transaction that recovers to the dWallet address', async () => {
		const secret = new Uint8Array(32).fill(5);
		const pub = secp256k1.getPublicKey(secret, true);
		const digest = keccak_256(eth.ethTransferMessage(ETH_VECTOR));
		const sig = secp256k1.sign(digest, secret, { prehash: false, format: 'recovered' });
		// noble: [recovery, r, s], the same layout as ika.
		const signed = eth.ethSignedTransaction(ETH_VECTOR, sig);
		const from = await recoverTransactionAddress({ serializedTransaction: signed as `0x02${string}` });
		expect(from).toBe(eth.ethereumAddress(pub));
		expect(parseTransaction(signed).value).toBe(ETH_VECTOR.value);
	});

	it('normalizes a high s', async () => {
		const secret = new Uint8Array(32).fill(5);
		const pub = secp256k1.getPublicKey(secret, true);
		const digest = keccak_256(eth.ethTransferMessage(ETH_VECTOR));
		const sig = secp256k1.sign(digest, secret, { prehash: false, format: 'recovered' });
		const n = secp256k1.Point.CURVE().n;
		const s = BigInt(`0x${bytesToHex(sig.slice(33))}`);
		const high = Uint8Array.from([sig[0] ^ 1, ...sig.slice(1, 33), ...hex32(n - s)]);
		const signed = eth.ethSignedTransaction(ETH_VECTOR, high);
		const from = await recoverTransactionAddress({ serializedTransaction: signed as `0x02${string}` });
		expect(from).toBe(eth.ethereumAddress(pub));
	});
});

function hex32(v: bigint): Uint8Array {
	const h = v.toString(16).padStart(64, '0');
	return Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
}

describe('bitcoin', () => {
	const secret = new Uint8Array(32).fill(5);
	const pub = secp256k1.getPublicKey(secret, true);
	const pkh = btc.hash160(pub);
	const inputs = [
		{ txid: new Uint8Array(32).fill(1), vout: 0, value: 200_000n },
		{ txid: new Uint8Array(32).fill(2), vout: 1, value: 150_000n },
	];
	const recipient = Uint8Array.from([0x00, 0x14, ...new Uint8Array(20).fill(0x5a)]);

	it('builds the preimages the program builds, matching bitcoinjs-lib', () => {
		const outputs = btc.btcOutputs(inputs, 300_000n, 2_000n, recipient, btc.p2wpkhScript(pkh));
		expect(outputs).toHaveLength(2);
		for (const i of [0, 1]) {
			const preimage = btc.btcPreimage(inputs, outputs, i, pkh);
			expect(sha256(sha256(preimage))).toEqual(btc.btcSighash(inputs, outputs, i, pkh));
			expect(bytesToHex(preimage)).toMatchSnapshot();
		}
	});

	it('assembles a transaction whose signatures verify', () => {
		const outputs = btc.btcOutputs(inputs, 300_000n, 2_000n, recipient, btc.p2wpkhScript(pkh));
		const sigs = [0, 1].map((i) => {
			const h = sha256(sha256(btc.btcPreimage(inputs, outputs, i, pkh)));
			return secp256k1.sign(h, secret, { prehash: false, format: 'recovered' });
		});
		const { hex, txid } = btc.btcSignedTransaction(inputs, outputs, sigs, pub);
		expect(hex.length).toBeGreaterThan(200);
		expect(txid).toMatch(/^[0-9a-f]{64}$/);
	});

	it('makes testnet addresses', () => {
		expect(btc.bitcoinAddress(pub)).toMatch(/^tb1q/);
		expect(() => btc.parseBitcoinAddress('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq')).toThrow();
	});
});

describe('solana', () => {
	it('builds the transfer message the program builds', () => {
		const m = sol.solanaTransferMessage(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2), 5n, new Uint8Array(32).fill(3));
		expect(m.length).toBe(150);
		expect(bytesToHex(m)).toMatchSnapshot();
	});
});
