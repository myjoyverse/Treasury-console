/**
 * Approximate dollar values, for orientation only. Test coins have no value;
 * this shows what the same amount of the real coin is worth today.
 */
import type { Chain } from '@treasury/core';
import { useEffect, useState } from 'react';

type Prices = Partial<Record<Chain, number>>;
let cache: { at: number; prices: Prices } | null = null;

async function load(): Promise<Prices> {
	if (cache && Date.now() - cache.at < 5 * 60_000) return cache.prices;
	const res = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana,ethereum,bitcoin&vs_currencies=usd');
	const j = (await res.json()) as Record<string, { usd: number }>;
	const prices = { solana: j.solana?.usd, ethereum: j.ethereum?.usd, bitcoin: j.bitcoin?.usd };
	cache = { at: Date.now(), prices };
	return prices;
}

export function usePrices(): Prices {
	const [prices, setPrices] = useState<Prices>(cache?.prices ?? {});
	useEffect(() => {
		load().then(setPrices, () => setPrices({}));
	}, []);
	return prices;
}

export function approxUsd(prices: Prices, chain: Chain, amount: string | null): string | null {
	const p = prices[chain];
	const n = Number(amount);
	if (!p || amount === null || amount === '' || !Number.isFinite(n)) return null;
	const usd = n * p;
	return `≈ $${usd.toLocaleString('en-US', { maximumFractionDigits: usd < 100 ? 2 : 0 })}`;
}
