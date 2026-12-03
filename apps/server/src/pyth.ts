/**
 * Getting a newer dollar price onto Solana devnet when the one Pyth keeps
 * there is old.
 *
 * Pyth's price service hands out prices signed by Pyth's network. Anyone
 * may place such a signed price into Pyth's price account on Solana: Pyth's
 * own program checks the signatures before it stores the price, and takes
 * only a price newer than the one it has. So this file only carries a
 * price; it cannot change one. The rules program reads the same account as
 * before.
 */
import { createRequire } from 'node:module';

import type { PythSolanaReceiver as Receiver } from '@pythnetwork/pyth-solana-receiver';
import type { Connection, Keypair, Transaction, VersionedTransaction } from '@solana/web3.js';
import { type Chain, program as P } from '@treasury/core';

/** What Pyth's price service says when it will not hand out a price. */
export class NoPriceService extends Error {}

/**
 * The newest signed price for a chain's coin, as Pyth's price service
 * returns it. Since August 2026 the service asks for an API key.
 */
export async function fetchSignedPrice(serviceUrl: string, apiKey: string | undefined, chain: Chain): Promise<string> {
	const url = `${serviceUrl}/v2/updates/price/latest?ids%5B%5D=${P.PYTH_PRICE_ID[chain]}&encoding=base64`;
	const res = await fetch(url, { headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} });
	if (res.status === 401 || res.status === 403) {
		throw new NoPriceService("Pyth's price service refused the request: it needs an API key (PYTH_API_KEY in .env).");
	}
	if (!res.ok) throw new NoPriceService(`Pyth's price service answered ${res.status}.`);
	const body = (await res.json()) as { binary?: { data?: string[] } };
	const signed = body.binary?.data?.[0];
	if (!signed) throw new NoPriceService("Pyth's price service sent no price.");
	return signed;
}

// Pyth's package is loaded in its CommonJS form: its other form does not
// load under Node (one of its own imports lacks a file extension).
const { PythSolanaReceiver } = createRequire(import.meta.url)('@pythnetwork/pyth-solana-receiver') as {
	PythSolanaReceiver: typeof Receiver;
};

type ReceiverWallet = ConstructorParameters<typeof Receiver>[0]['wallet'];

/**
 * Place a signed price into the price account Pyth keeps for the coin
 * (the same account the rules program reads). `payer` pays the devnet fees.
 */
export async function placeSignedPrice(connection: Connection, payer: Keypair, signedPrice: string): Promise<string[]> {
	const sign = <T extends Transaction | VersionedTransaction>(tx: T): T => {
		if ('version' in tx) tx.sign([payer]);
		else tx.partialSign(payer);
		return tx;
	};
	const wallet = {
		payer,
		publicKey: payer.publicKey,
		signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => sign(tx),
		signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]) => txs.map(sign),
	} as ReceiverWallet;
	const receiver = new PythSolanaReceiver({ connection, wallet });
	// Closing the working accounts afterwards returns their deposit to the payer.
	const builder = receiver.newTransactionBuilder({ closeUpdateAccounts: true });
	await builder.addUpdatePriceFeed([signedPrice], 0);
	const transactions = await builder.buildVersionedTransactions({ computeUnitPriceMicroLamports: 50_000, tightComputeBudget: true });
	return receiver.provider.sendAll(transactions, { commitment: 'confirmed' });
}
