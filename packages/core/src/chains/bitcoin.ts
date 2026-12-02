/**
 * Bitcoin (testnet4): addresses, the BIP-143 preimages the rules program
 * builds, and the signed transaction.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import * as bitcoin from 'bitcoinjs-lib';

export const BTC_NETWORK = bitcoin.networks.testnet; // testnet4 uses the same address format
export const MEMPOOL_API = 'https://mempool.space/testnet4/api';
export const BTC_SEQUENCE = 0xfffffffd;
export const BTC_DUST = 546n;

export function hash160(data: Uint8Array): Uint8Array {
	return ripemd160(sha256(data));
}

export function p2wpkhScript(pubkeyHash: Uint8Array): Uint8Array {
	return Uint8Array.from([0x00, 0x14, ...pubkeyHash]);
}

export function bitcoinAddress(compressedPublicKey: Uint8Array): string {
	return bitcoin.address.toBech32(hash160(compressedPublicKey), 0, BTC_NETWORK.bech32);
}

/** The output script of a testnet address: P2WPKH or P2TR only. */
export function parseBitcoinAddress(address: string): Uint8Array {
	let script: Uint8Array;
	try {
		script = bitcoin.address.toOutputScript(address.trim(), BTC_NETWORK);
	} catch {
		throw new Error('This is not a Bitcoin test network address');
	}
	const ok =
		(script.length === 22 && script[0] === 0x00 && script[1] === 0x14) ||
		(script.length === 34 && script[0] === 0x51 && script[1] === 0x20);
	if (!ok) throw new Error('Only native SegWit (tb1q…) and Taproot (tb1p…) addresses are supported');
	return script;
}

export function scriptToAddress(script: Uint8Array): string {
	return bitcoin.address.fromOutputScript(script, BTC_NETWORK);
}

export interface BtcInput {
	/** In the order a transaction serializes it: the reverse of the displayed id. */
	txid: Uint8Array;
	vout: number;
	value: bigint;
}

export interface BtcOutput {
	value: bigint;
	script: Uint8Array;
}

/** The outputs the rules program builds: the payment, then change if not dust. */
export function btcOutputs(
	inputs: BtcInput[],
	amount: bigint,
	fee: bigint,
	recipientScript: Uint8Array,
	ownScript: Uint8Array,
): BtcOutput[] {
	const total = inputs.reduce((sum, i) => sum + i.value, 0n);
	const change = total - amount - fee;
	if (change < 0n) throw new Error('not enough bitcoin');
	const outputs: BtcOutput[] = [{ value: amount, script: recipientScript }];
	if (change >= BTC_DUST) outputs.push({ value: change, script: ownScript });
	return outputs;
}

function unsignedTransaction(inputs: BtcInput[], outputs: BtcOutput[]): bitcoin.Transaction {
	const tx = new bitcoin.Transaction();
	tx.version = 2;
	tx.locktime = 0;
	for (const input of inputs) tx.addInput(input.txid, input.vout, BTC_SEQUENCE);
	for (const output of outputs) tx.addOutput(output.script, output.value);
	return tx;
}

/** The BIP-143 preimage the rules program builds for input `index`. */
export function btcPreimage(
	inputs: BtcInput[],
	outputs: BtcOutput[],
	index: number,
	pubkeyHash: Uint8Array,
): Uint8Array {
	const dsha = (b: Uint8Array) => sha256(sha256(b));
	const u32 = (n: number) => {
		const v = new DataView(new ArrayBuffer(4));
		v.setUint32(0, n, true);
		return new Uint8Array(v.buffer);
	};
	const u64 = (n: bigint) => {
		const v = new DataView(new ArrayBuffer(8));
		v.setBigUint64(0, n, true);
		return new Uint8Array(v.buffer);
	};
	const cat = (...parts: Uint8Array[]) => {
		const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
		let o = 0;
		for (const p of parts) {
			out.set(p, o);
			o += p.length;
		}
		return out;
	};
	const prevouts = cat(...inputs.flatMap((i) => [i.txid, u32(i.vout)]));
	const sequences = cat(...inputs.map(() => u32(BTC_SEQUENCE)));
	const outs = cat(...outputs.flatMap((o) => [u64(o.value), Uint8Array.of(o.script.length), o.script]));
	const input = inputs[index];
	return cat(
		u32(2),
		dsha(prevouts),
		dsha(sequences),
		input.txid,
		u32(input.vout),
		Uint8Array.of(0x19, 0x76, 0xa9, 0x14),
		pubkeyHash,
		Uint8Array.of(0x88, 0xac),
		u64(input.value),
		u32(BTC_SEQUENCE),
		dsha(outs),
		u32(0),
		u32(1),
	);
}

/** The sighash bitcoinjs-lib computes, to check our preimage against. */
export function btcSighash(inputs: BtcInput[], outputs: BtcOutput[], index: number, pubkeyHash: Uint8Array): Uint8Array {
	const tx = unsignedTransaction(inputs, outputs);
	const scriptCode = bitcoin.payments.p2pkh({ hash: pubkeyHash }).output!;
	return tx.hashForWitnessV0(index, scriptCode, inputs[index].value, bitcoin.Transaction.SIGHASH_ALL);
}

const CURVE_ORDER = secp256k1.Point.CURVE().n;

/** A DER signature with SIGHASH_ALL, from ika's 65-byte signature, with a low s. */
function derSignature(signature: Uint8Array): Uint8Array {
	const r = BigInt(`0x${bytesToHex(signature.slice(1, 33))}`);
	let s = BigInt(`0x${bytesToHex(signature.slice(33, 65))}`);
	if (s > CURVE_ORDER / 2n) s = CURVE_ORDER - s;
	const sig = new secp256k1.Signature(r, s);
	return Uint8Array.from([...sig.toBytes('der'), bitcoin.Transaction.SIGHASH_ALL]);
}

/** The signed transaction, hex, and its id. */
export function btcSignedTransaction(
	inputs: BtcInput[],
	outputs: BtcOutput[],
	signatures: Uint8Array[],
	compressedPublicKey: Uint8Array,
): { hex: string; txid: string } {
	const tx = unsignedTransaction(inputs, outputs);
	signatures.forEach((signature, i) => {
		tx.setWitness(i, [derSignature(signature), compressedPublicKey]);
	});
	return { hex: tx.toHex(), txid: tx.getId() };
}

/** The serialized-order txid of an id as explorers display it. */
export function txidToInternal(displayed: string): Uint8Array {
	return hexToBytes(displayed).reverse();
}

export function btcExplorerUrl(idOrAddress: string, kind: 'tx' | 'address' = 'tx'): string {
	return `https://mempool.space/testnet4/${kind}/${idOrAddress}`;
}
