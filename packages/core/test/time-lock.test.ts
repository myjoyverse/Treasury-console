import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import { type Organization, program as P, type RuleTemplate } from '../src/index.ts';

const supplier = Keypair.generate().publicKey.toBase58();
const stranger = Keypair.generate().publicKey.toBase58();

const rules: RuleTemplate[] = [
	{ template: 'approved-recipients-only', name: 'Approved only', chains: ['solana'] },
	{ template: 'time-lock', name: 'Wait an hour', thresholds: { solana: '0.5' }, delaySeconds: 3600 },
	{ template: 'approval-over-threshold', name: 'Two above 1 SOL', thresholds: { solana: '1' }, approvals: 2 },
	{ template: 'time-lock', name: 'Wait a day', thresholds: { solana: '5' }, delaySeconds: 86400 },
];

const org = {
	frozen: false,
	rules,
	recipients: [{ chain: 'solana', address: supplier, name: 'Acme' }],
	spending: [],
} as unknown as Organization;

const sol = (n: number) => BigInt(Math.round(n * 1e9));

describe('time lock', () => {
	it('round-trips through the rules program format', () => {
		for (const rule of rules) expect(P.ruleFromProgram(P.ruleToProgram(rule))).toEqual(rule);
	});

	it('adds to the deciding rule, and the longest wait wins', () => {
		expect(P.previewDecision(org, 0, 'solana', supplier, sol(0.1))).toMatchObject({ outcome: 'allow', timeLock: null });
		expect(P.previewDecision(org, 0, 'solana', supplier, sol(0.6))).toMatchObject({
			outcome: 'allow',
			timeLock: { seconds: 3600, ruleName: 'Wait an hour' },
		});
		expect(P.previewDecision(org, 0, 'solana', supplier, sol(2))).toMatchObject({
			outcome: 'needs-approval',
			ruleName: 'Two above 1 SOL',
			timeLock: { seconds: 3600 },
		});
		expect(P.previewDecision(org, 0, 'solana', supplier, sol(6))).toMatchObject({ timeLock: { seconds: 86400, ruleName: 'Wait a day' } });
	});

	it('does not apply to a blocked payment', () => {
		expect(P.previewDecision(org, 0, 'solana', stranger, sol(6))).toMatchObject({ outcome: 'block', ruleName: 'Approved only', timeLock: null });
	});

	it('words a wait plainly', () => {
		expect(P.formatDuration(60)).toBe('1 minute');
		expect(P.formatDuration(5400)).toBe('90 minutes');
		expect(P.formatDuration(86400 * 2)).toBe('2 days');
	});
});
