import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import { type Organization, program as P, type RuleTemplate, type SpendingStatus } from '../src/index.ts';

const supplier = Keypair.generate().publicKey.toBase58();
const stranger = Keypair.generate().publicKey.toBase58();
const NOW = 1_800_000_000_000;
const DAY = 86_400;

const rules: RuleTemplate[] = [
	{ template: 'approved-recipients-only', name: 'Approved only', chains: ['solana'] },
	{ template: 'approval-over-threshold', name: 'Two above 1 SOL', thresholds: { solana: '1' }, approvals: 2 },
	{ template: 'spending-limit', name: 'At most 3 SOL a day', limits: { solana: '3', ethereum: '0.3' }, period: { kind: 'fixed', seconds: DAY } },
];

const used = (spent: string, left: string, periodEndsAt: number | null): SpendingStatus => ({
	ruleIndex: 2,
	ruleName: 'At most 3 SOL a day',
	member: null,
	unit: 'coin',
	chain: 'solana',
	limit: '3',
	spent,
	left,
	period: { kind: 'fixed', seconds: DAY },
	periodEndsAt,
});

const org = (spending: SpendingStatus[]) =>
	({ frozen: false, rules, recipients: [{ chain: 'solana', address: supplier, name: 'Acme' }], spending }) as unknown as Organization;

const sol = (n: number) => BigInt(Math.round(n * 1e9));

describe('spending limit', () => {
	it('round-trips through the rules program format', () => {
		for (const rule of rules) expect(P.ruleFromProgram(P.ruleToProgram(rule))).toEqual(rule);
		expect(P.ruleToProgram(rules[2])).toMatchObject({ kind: 2, outcome: 4, chains: 0b011, period_seconds: DAY });
	});

	it('stores calendar periods as 1, 2 and 3, and ends them on UTC boundaries', () => {
		for (const [i, unit] of (['day', 'week', 'month'] as const).entries()) {
			const rule: RuleTemplate = { template: 'spending-limit', name: 'Cap', limits: { solana: '1' }, period: { kind: 'calendar', unit } };
			expect(P.ruleToProgram(rule).period_seconds).toBe(i + 1);
			expect(P.ruleFromProgram(P.ruleToProgram(rule))).toEqual(rule);
		}
		const monday = Date.UTC(2026, 10, 30);
		expect(P.periodEnd({ kind: 'calendar', unit: 'day' }, Date.UTC(2026, 11, 3))).toBe(Date.UTC(2026, 11, 4));
		expect(P.periodEnd({ kind: 'calendar', unit: 'week' }, monday)).toBe(Date.UTC(2026, 11, 7));
		expect(P.periodEnd({ kind: 'calendar', unit: 'month' }, Date.UTC(2026, 11, 1))).toBe(Date.UTC(2027, 0, 1));
		expect(P.periodEnd({ kind: 'calendar', unit: 'month' }, Date.UTC(2024, 1, 1))).toBe(Date.UTC(2024, 2, 1));
		expect(P.periodEnd({ kind: 'fixed', seconds: 3600 }, 1000)).toBe(3_601_000);
	});

	it('blocks a payment that would take the period over the limit', () => {
		const running = org([used('2.7', '0.3', NOW + 3_600_000)]);
		expect(P.previewDecision(running, 0, 'solana', supplier, sol(0.3), NOW)).toMatchObject({ outcome: 'allow', spendingLimit: null });
		expect(P.previewDecision(running, 0, 'solana', supplier, sol(0.4), NOW)).toEqual({
			outcome: 'block',
			ruleName: 'At most 3 SOL a day',
			ruleIndex: 2,
			approvalsNeeded: 0,
			timeLock: null,
			spendingLimit: { left: '0.3', unit: 'coin', periodEndsAt: NOW + 3_600_000 },
			noPrice: false,
		});
	});

	it('counts from zero once the period has ended, or before it starts', () => {
		const ended = org([used('2.7', '0.3', NOW - 1)]);
		expect(P.previewDecision(ended, 0, 'solana', supplier, sol(0.9), NOW)).toMatchObject({ outcome: 'allow' });
		const fresh = org([used('0', '3', null)]);
		expect(P.previewDecision(fresh, 0, 'solana', supplier, sol(4), NOW)).toMatchObject({
			outcome: 'block',
			spendingLimit: { left: '3', periodEndsAt: null },
		});
	});

	it('applies on top of the deciding rule, and never rescues a blocked payment', () => {
		const running = org([used('1', '2', NOW + 1000)]);
		// Held for approval and within the limit: still held.
		expect(P.previewDecision(running, 0, 'solana', supplier, sol(2), NOW)).toMatchObject({
			outcome: 'needs-approval',
			ruleName: 'Two above 1 SOL',
		});
		// Held for approval but over the limit: blocked by the limit.
		expect(P.previewDecision(running, 0, 'solana', supplier, sol(2.5), NOW)).toMatchObject({
			outcome: 'block',
			ruleName: 'At most 3 SOL a day',
		});
		// Blocked by an earlier rule: that rule is named.
		expect(P.previewDecision(running, 0, 'solana', stranger, sol(0.1), NOW)).toMatchObject({
			outcome: 'block',
			ruleName: 'Approved only',
			spendingLimit: null,
		});
	});
});

describe('limits for one person', () => {
	const personal: RuleTemplate[] = [
		{ template: 'per-payment-limit', name: 'Sam: 1 SOL a payment', limits: { solana: '1' }, member: 1 },
		{ template: 'spending-limit', name: 'Sam: 2 SOL a week', limits: { solana: '2' }, period: { kind: 'calendar', unit: 'week' }, member: 1 },
		{ template: 'per-payment-limit', name: 'Nobody above 10 SOL', limits: { solana: '10' } },
	];
	const sams = (spent: string, left: string): SpendingStatus => ({
		ruleIndex: 1,
		ruleName: 'Sam: 2 SOL a week',
		member: 1,
		unit: 'coin',
		chain: 'solana',
		limit: '2',
		spent,
		left,
		period: { kind: 'calendar', unit: 'week' },
		periodEndsAt: NOW + 3_600_000,
	});
	const team = (spending: SpendingStatus[]) => ({ frozen: false, rules: personal, recipients: [], spending }) as unknown as Organization;

	it('round-trips, storing the member as index plus one', () => {
		for (const rule of personal) expect(P.ruleFromProgram(P.ruleToProgram(rule))).toEqual(rule);
		expect(P.ruleToProgram(personal[0]).approvals).toBe(2);
		expect(P.ruleToProgram(personal[1]).approvals).toBe(2);
		expect(P.ruleToProgram(personal[2]).approvals).toBe(0);
	});

	it("applies a person's single-payment limit only to that person", () => {
		const o = team([]);
		expect(P.previewDecision(o, 1, 'solana', supplier, sol(1.5), NOW)).toMatchObject({ outcome: 'block', ruleName: 'Sam: 1 SOL a payment' });
		expect(P.previewDecision(o, 0, 'solana', supplier, sol(1.5), NOW)).toMatchObject({ outcome: 'allow' });
		expect(P.previewDecision(o, 0, 'solana', supplier, sol(11), NOW)).toMatchObject({ outcome: 'block', ruleName: 'Nobody above 10 SOL' });
	});

	it("counts a person's spending limit only against that person", () => {
		const o = team([sams('1.5', '0.5')]);
		expect(P.previewDecision(o, 1, 'solana', supplier, sol(0.8), NOW)).toMatchObject({
			outcome: 'block',
			ruleName: 'Sam: 2 SOL a week',
			spendingLimit: { left: '0.5' },
		});
		expect(P.previewDecision(o, 1, 'solana', supplier, sol(0.5), NOW)).toMatchObject({ outcome: 'allow' });
		expect(P.previewDecision(o, 0, 'solana', supplier, sol(0.8), NOW)).toMatchObject({ outcome: 'allow' });
		expect(P.previewDecision(o, null, 'solana', supplier, sol(0.8), NOW)).toMatchObject({ outcome: 'allow' });
	});
});

describe('limits in dollars', () => {
	const inDollars: RuleTemplate[] = [
		{ template: 'per-payment-limit', name: 'No payment over $50', limits: { solana: '50', ethereum: '99.5' }, unit: 'usd' },
		{ template: 'spending-limit', name: 'At most $100 a day', limits: { solana: '100' }, period: { kind: 'calendar', unit: 'day' }, unit: 'usd' },
	];
	const daily = (spent: string, left: string): SpendingStatus => ({
		ruleIndex: 1,
		ruleName: 'At most $100 a day',
		member: null,
		chain: 'solana',
		unit: 'usd',
		limit: '100',
		spent,
		left,
		period: { kind: 'calendar', unit: 'day' },
		periodEndsAt: NOW + 3_600_000,
	});
	const team = (spending: SpendingStatus[]) => ({ frozen: false, rules: inDollars, recipients: [], spending }) as unknown as Organization;
	// $100 a coin, published 30 seconds before NOW.
	const at100 = { price: 10_000_000_000n, exponent: -8, publishedAt: NOW / 1000 - 30 };

	it('round-trips, storing dollars in millionths and marking the unit', () => {
		for (const rule of inDollars) expect(P.ruleFromProgram(P.ruleToProgram(rule))).toEqual(rule);
		const p = P.ruleToProgram(inDollars[0]);
		expect(p.delay_seconds).toBe(1);
		expect(p.limits.map(String)).toEqual(['50000000', '99500000', '0']);
		expect(P.ruleToProgram(rules[2]).delay_seconds).toBe(0);
	});

	it('values a payment the way the rules program does, rounding up', () => {
		const price = { price: 6_495_016_027n, exponent: -8, publishedAt: 0 };
		expect(P.dollarsFor('solana', 500_000_000n, price)).toBe(32_475_081n);
		expect(P.dollarsFor('ethereum', 10n ** 16n, { ...price, price: 200_000_000_000n })).toBe(20_000_000n);
		expect(P.dollarsFor('bitcoin', 100_000n, { price: 5_325_450n, exponent: -2, publishedAt: 0 })).toBe(53_254_500n);
		expect(P.dollarsFor('solana', 1n, price)).toBe(1n);
	});

	it('reads a real devnet price account, and nothing that is not one', () => {
		const data = Buffer.from(
			'22f123639d7ef4cd60314704340deddf371fd42472148f248e9d1a6d1a5eb2ac3acd8b7fd5d6b24301ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d5b14228301000000c6342c0000000000f8ffffffcb46116b00000000ca46116b000000000864aa88010000004d9f34000000000092d9871f0000000000',
			'hex',
		);
		const price = P.decodePythPrice('solana', P.PYTH_RECEIVER, data)!;
		expect(price).toEqual({ price: 6_495_016_027n + 2_897_094n, exponent: -8, publishedAt: 1_796_294_347 });
		expect(P.priceInDollars(price)).toBeCloseTo(64.979, 2);
		expect(P.priceIsFresh(price, 1_796_294_347 + 600)).toBe(true);
		expect(P.priceIsFresh(price, 1_796_294_347 + 601)).toBe(false);
		expect(P.decodePythPrice('ethereum', P.PYTH_RECEIVER, data)).toBeNull();
		expect(P.decodePythPrice('solana', Keypair.generate().publicKey, data)).toBeNull();
		expect(P.pythPriceAccount('solana').toBase58()).toBe('7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE');
		expect(P.pythPriceAccount('ethereum').toBase58()).toBe('42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC');
		expect(P.pythPriceAccount('bitcoin').toBase58()).toBe('4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo');
	});

	it('blocks over the dollar limit, and blocks everything without a recent price', () => {
		const o = team([]);
		expect(P.previewDecision(o, 0, 'solana', supplier, sol(0.4), NOW, at100)).toMatchObject({ outcome: 'allow', noPrice: false });
		expect(P.previewDecision(o, 0, 'solana', supplier, sol(0.6), NOW, at100)).toMatchObject({
			outcome: 'block',
			ruleName: 'No payment over $50',
			noPrice: false,
		});
		// No price, or one that is 11 minutes old.
		expect(P.previewDecision(o, 0, 'solana', supplier, sol(0.01), NOW, null)).toMatchObject({
			outcome: 'block',
			ruleName: 'No payment over $50',
			noPrice: true,
		});
		const old = { ...at100, publishedAt: NOW / 1000 - 660 };
		expect(P.previewDecision(o, 0, 'solana', supplier, sol(0.01), NOW, old)).toMatchObject({ outcome: 'block', noPrice: true });
		// Bitcoin has no dollar limit here, so it needs no price.
		expect(P.previewDecision(o, 0, 'bitcoin', 'tb1q4xxgu8w8kfe3xylycrmyustrp56f9ausnnry07', 1000n, NOW, null)).toMatchObject({ outcome: 'allow' });
	});

	it('adds up dollars for a spending limit', () => {
		const o = team([daily('70', '30')]);
		expect(P.previewDecision(o, 0, 'solana', supplier, sol(0.3), NOW, at100)).toMatchObject({ outcome: 'allow' });
		expect(P.previewDecision(o, 0, 'solana', supplier, sol(0.31), NOW, at100)).toEqual({
			outcome: 'block',
			ruleName: 'At most $100 a day',
			ruleIndex: 1,
			approvalsNeeded: 0,
			timeLock: null,
			spendingLimit: { left: '30', unit: 'usd', periodEndsAt: NOW + 3_600_000 },
			noPrice: false,
		});
	});
});
