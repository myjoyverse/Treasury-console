/**
 * Ethereum (Sepolia test network): addresses, the EIP-1559 transfer the
 * rules program builds, and the signed transaction.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { getAddress, isAddress, serializeTransaction, type TransactionSerializableEIP1559 } from 'viem';

export const SEPOLIA_CHAIN_ID = 11155111;
export const SEPOLIA_RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
/** The most gas the rules program lets a transfer have. */
export const ETH_MAX_GAS = 500_000n;
/** The fee cap the rules program enforces: max fee per gas times gas limit, in wei (0.005 ETH). */
export const ETH_FEE_CAP_WEI = 5_000_000_000_000_000n;

/** The Ethereum address of a compressed secp256k1 public key. */
export function ethereumAddress(compressedPublicKey: Uint8Array): `0x${string}` {
	const point = secp256k1.Point.fromBytes(compressedPublicKey);
	const uncompressed = point.toBytes(false);
	const hash = keccak_256(uncompressed.slice(1));
	return getAddress(`0x${bytesToHex(hash.slice(12))}`);
}

export function parseEthereumAddress(address: string): Uint8Array {
	const text = address.trim();
	if (!isAddress(text, { strict: false })) throw new Error('This is not an Ethereum address');
	return hexToBytes(text.slice(2).toLowerCase());
}

export interface EthTransfer {
	chainId: number;
	nonce: bigint;
	maxPriorityFeePerGas: bigint;
	maxFeePerGas: bigint;
	gasLimit: bigint;
	to: `0x${string}`;
	value: bigint;
}

function unsigned(tx: EthTransfer): TransactionSerializableEIP1559 {
	return {
		type: 'eip1559',
		chainId: tx.chainId,
		nonce: Number(tx.nonce),
		maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
		maxFeePerGas: tx.maxFeePerGas,
		gas: tx.gasLimit,
		to: tx.to,
		value: tx.value,
		data: '0x',
		accessList: [],
	};
}

/** `0x02 || rlp([...])`: the bytes whose Keccak-256 the account signs. */
export function ethTransferMessage(tx: EthTransfer): Uint8Array {
	return hexToBytes(serializeTransaction(unsigned(tx)).slice(2));
}

const CURVE_ORDER = secp256k1.Point.CURVE().n;

/**
 * The signed transaction, from ika's 65-byte ECDSA signature (the recovery
 * byte, then r and s). Ethereum accepts only a low s, so a high s is
 * replaced by n - s, which flips the recovery bit.
 */
export function ethSignedTransaction(tx: EthTransfer, signature: Uint8Array): `0x${string}` {
	if (signature.length !== 65) throw new Error('an ECDSA signature from ika is 65 bytes');
	let recovery = signature[0] & 1;
	const r = BigInt(`0x${bytesToHex(signature.slice(1, 33))}`);
	let s = BigInt(`0x${bytesToHex(signature.slice(33, 65))}`);
	if (s > CURVE_ORDER / 2n) {
		s = CURVE_ORDER - s;
		recovery ^= 1;
	}
	return serializeTransaction(unsigned(tx), {
		r: `0x${r.toString(16).padStart(64, '0')}`,
		s: `0x${s.toString(16).padStart(64, '0')}`,
		yParity: recovery,
	});
}

export function ethExplorerUrl(hashOrAddress: string, kind: 'tx' | 'address' = 'tx'): string {
	return `https://sepolia.etherscan.io/${kind}/${hashOrAddress}`;
}
