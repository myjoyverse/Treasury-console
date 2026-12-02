/** Reading balances and fees, and sending signed transactions, on the three test networks. */
import type { Connection, PublicKey } from '@solana/web3.js';

async function jsonRpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
	const res = await fetch(url, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
	});
	const body = (await res.json()) as { result?: T; error?: { message: string } };
	if (body.error) throw new Error(`${method}: ${body.error.message}`);
	return body.result as T;
}

async function getJson<T>(url: string): Promise<T> {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
	return (await res.json()) as T;
}

// ── Solana ──

export async function solanaBalance(connection: Connection, address: PublicKey): Promise<bigint> {
	return BigInt(await connection.getBalance(address, 'confirmed'));
}

// ── Ethereum ──

export async function ethBalance(rpc: string, address: string): Promise<bigint> {
	return BigInt(await jsonRpc<string>(rpc, 'eth_getBalance', [address, 'latest']));
}

export async function ethNonce(rpc: string, address: string): Promise<bigint> {
	return BigInt(await jsonRpc<string>(rpc, 'eth_getTransactionCount', [address, 'pending']));
}

/** Fees for a transfer that may wait some minutes for approval: twice the base fee plus the tip. */
export async function ethFees(rpc: string): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
	const block = await jsonRpc<{ baseFeePerGas: string }>(rpc, 'eth_getBlockByNumber', ['latest', false]);
	const tip = BigInt(await jsonRpc<string>(rpc, 'eth_maxPriorityFeePerGas', []));
	const priority = tip > 0n ? tip : 1_000_000_000n;
	return { maxFeePerGas: BigInt(block.baseFeePerGas) * 2n + priority, maxPriorityFeePerGas: priority };
}

export async function ethBroadcast(rpc: string, signedHex: string): Promise<string> {
	return jsonRpc<string>(rpc, 'eth_sendRawTransaction', [signedHex]);
}

// ── Bitcoin (mempool.space testnet4) ──

interface AddressStats {
	chain_stats: { funded_txo_sum: number; spent_txo_sum: number };
	mempool_stats: { funded_txo_sum: number; spent_txo_sum: number };
}

export async function btcBalance(api: string, address: string): Promise<bigint> {
	const s = await getJson<AddressStats>(`${api}/address/${address}`);
	return BigInt(
		s.chain_stats.funded_txo_sum -
			s.chain_stats.spent_txo_sum +
			s.mempool_stats.funded_txo_sum -
			s.mempool_stats.spent_txo_sum,
	);
}

export interface Utxo {
	txid: string;
	vout: number;
	value: number;
	status: { confirmed: boolean };
}

export async function btcUtxos(api: string, address: string): Promise<Utxo[]> {
	return getJson<Utxo[]>(`${api}/address/${address}/utxo`);
}

/** Satoshis per virtual byte for confirmation within about half an hour. */
export async function btcFeeRate(api: string): Promise<number> {
	const fees = await getJson<{ halfHourFee: number }>(`${api}/v1/fees/recommended`);
	return Math.max(1, fees.halfHourFee);
}

/** A P2WPKH spend's size, in virtual bytes, with two outputs. */
export function btcVbytes(inputs: number): number {
	return Math.ceil(10.5 + inputs * 68 + 2 * 31);
}

export async function btcBroadcast(api: string, hex: string): Promise<string> {
	const res = await fetch(`${api}/tx`, { method: 'POST', body: hex });
	const text = await res.text();
	if (!res.ok) throw new Error(`Bitcoin network refused the transaction: ${text}`);
	return text.trim();
}
