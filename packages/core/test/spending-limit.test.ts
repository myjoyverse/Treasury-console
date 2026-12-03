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
		expect(P.previewDecision(running, 'solana', supplier, sol(0.3), NOW)).toMatchObject({ outcome: 'allow', spendingLimit: null });
		expect(P.previewDecision(running, 'solana', supplier, sol(0.4), NOW)).toEqual({
			outcome: 'block',
			ruleName: 'At most 3 SOL a day',
			ruleIndex: 2,
			approvalsNeeded: 0,
			timeLock: null,
			spendingLimit: { left: '0.3', periodEndsAt: NOW + 3_600_000 },
		});
	});

	it('counts from zero once the period has ended, or before it starts', () => {
		const ended = org([used('2.7', '0.3', NOW - 1)]);
		expect(P.previewDecision(ended, 'solana', supplier, sol(0.9), NOW)).toMatchObject({ outcome: 'allow' });
		const fresh = org([used('0', '3', null)]);
		expect(P.previewDecision(fresh, 'solana', supplier, sol(4), NOW)).toMatchObject({
			outcome: 'block',
			spendingLimit: { left: '3', periodEndsAt: null },
		});
	});

	it('applies on top of the deciding rule, and never rescues a blocked payment', () => {
		const running = org([used('1', '2', NOW + 1000)]);
		// Held for approval and within the limit: still held.
		expect(P.previewDecision(running, 'solana', supplier, sol(2), NOW)).toMatchObject({
			outcome: 'needs-approval',
			ruleName: 'Two above 1 SOL',
		});
		// Held for approval but over the limit: blocked by the limit.
		expect(P.previewDecision(running, 'solana', supplier, sol(2.5), NOW)).toMatchObject({
			outcome: 'block',
			ruleName: 'At most 3 SOL a day',
		});
		// Blocked by an earlier rule: that rule is named.
		expect(P.previewDecision(running, 'solana', stranger, sol(0.1), NOW)).toMatchObject({
			outcome: 'block',
			ruleName: 'Approved only',
			spendingLimit: null,
		});
	});
});
