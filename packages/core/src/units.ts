import type { Chain } from './types.ts';

/** Each coin's decimals: lamports, wei and satoshis. */
export const DECIMALS: Record<Chain, number> = { solana: 9, ethereum: 18, bitcoin: 8 };
export const SYMBOL: Record<Chain, string> = { solana: 'SOL', ethereum: 'ETH', bitcoin: 'BTC' };
export const CHAIN_LABEL: Record<Chain, string> = {
	solana: 'Solana',
	ethereum: 'Ethereum',
	bitcoin: 'Bitcoin',
};
export const CHAIN_INDEX: Record<Chain, number> = { solana: 0, ethereum: 1, bitcoin: 2 };
export const CHAIN_BY_INDEX: Chain[] = ['solana', 'ethereum', 'bitcoin'];

/** "1.5" SOL -> 1500000000n lamports. Throws on anything but a plain decimal. */
export function toBaseUnits(chain: Chain, amount: string): bigint {
	const text = amount.trim();
	if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`"${amount}" is not an amount`);
	const [whole, fraction = ''] = text.split('.');
	const decimals = DECIMALS[chain];
	if (fraction.length > decimals) {
		throw new Error(`${SYMBOL[chain]} has at most ${decimals} decimal places`);
	}
	return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0') || '0');
}

/** 1500000000n lamports -> "1.5". */
export function fromBaseUnits(chain: Chain, value: bigint): string {
	const decimals = BigInt(DECIMALS[chain]);
	const scale = 10n ** decimals;
	const whole = value / scale;
	const fraction = (value % scale).toString().padStart(Number(decimals), '0').replace(/0+$/, '');
	return fraction ? `${whole}.${fraction}` : whole.toString();
}

export function formatAmount(chain: Chain, amount: string): string {
	return `${amount} ${SYMBOL[chain]}`;
}

/** Dollar limits are stored in millionths of a dollar. */
const DOLLAR_DECIMALS = 6;

/** "99.5" dollars -> 99500000n millionths. Throws on anything but a plain decimal. */
export function toDollarUnits(amount: string): bigint {
	const text = amount.trim();
	if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`"${amount}" is not an amount`);
	const [whole, fraction = ''] = text.split('.');
	if (fraction.length > DOLLAR_DECIMALS) throw new Error(`A dollar amount has at most ${DOLLAR_DECIMALS} decimal places`);
	return BigInt(whole) * 10n ** BigInt(DOLLAR_DECIMALS) + BigInt(fraction.padEnd(DOLLAR_DECIMALS, '0') || '0');
}

/** 99500000n millionths -> "99.5". */
export function fromDollarUnits(value: bigint): string {
	const scale = 10n ** BigInt(DOLLAR_DECIMALS);
	const fraction = (value % scale).toString().padStart(DOLLAR_DECIMALS, '0').replace(/0+$/, '');
	return fraction ? `${value / scale}.${fraction}` : (value / scale).toString();
}
