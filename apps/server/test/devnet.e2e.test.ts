/**
 * End to end on devnet, through the backend's HTTP API, the way the console
 * and the phone use it. Needs `npm run setup` and a running backend
 * (`npm run start -w @treasury/server`). Takes a few minutes.
 *
 *   npm run test:devnet -w @treasury/server
 *
 * Solana always runs. Ethereum and Bitcoin run when the treasury holds
 * faucet coins on that network, and are skipped otherwise.
 * The organization is created once and reused, because each wallet can
 * belong to one organization. The test's admin key is kept in
 * state/e2e-admin.json.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { p256 } from '@noble/curves/nist.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { Connection, Keypair, LAMPORTS_PER_SOL, Transaction } from '@solana/web3.js';
import { type Balance, bitcoin as btc, type Chain, type CoinPrice, ethereum as eth, type HistoryEntry, type Organization, type Payment, type PaymentDraft, type RuleDecision, type RuleTemplate, toBaseUnits } from '@treasury/core';
import { describe, expect, it } from 'vitest';

import { env, readKeypair, STATE_DIR, writeKeypair } from '../src/config.ts';

const e = env();
const API = `http://127.0.0.1:${e.port}/api`;
const connection = new Connection(e.solanaRpc, 'confirmed');

async function api<T>(path: string, body?: unknown): Promise<T> {
	const res = await fetch(`${API}${path}`, {
		method: body === undefined ? 'GET' : 'POST',
		headers: { 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const json = (await res.json()) as T & { error?: string };
	if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
	return json;
}

/** What the console does: get a prepared transaction, sign it, hand it back. */
async function act(signer: Keypair, path: string, body: object, extra: object = {}) {
	const { id, transaction } = await api<{ id: string; transaction: string }>(path, body);
	const tx = Transaction.from(Buffer.from(transaction, 'base64'));
	tx.partialSign(signer);
	const signed = tx.serialize({ requireAllSignatures: false }).toString('base64');
	return api<{ signature: string }>('/submit', { id, transaction: signed, ...extra });
}

const adminPath = resolve(STATE_DIR, 'e2e-admin.json');
if (!existsSync(adminPath)) writeKeypair(adminPath, Keypair.generate());
const admin = readKeypair(adminPath);
const supplier = Keypair.generate();
const approverPasskey = p256.utils.randomSecretKey();
// Fresh addresses to pay on the other two networks.
const ethSupplier = eth.ethereumAddress(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true));
const ethStranger = eth.ethereumAddress(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true));
const btcSupplier = btc.bitcoinAddress(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true));
const btcStranger = btc.bitcoinAddress(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true));

/** What an address has received, in the network's smallest unit, including transfers not yet in a block. */
async function received(chain: 'ethereum' | 'bitcoin', address: string): Promise<bigint> {
	if (chain === 'ethereum') {
		const res = await fetch(e.sepoliaRpc, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [address, 'latest'] }),
		});
		return BigInt(((await res.json()) as { result: string }).result);
	}
	const stats = (await (await fetch(`${e.mempoolApi}/address/${address}`)).json()) as {
		chain_stats: { funded_txo_sum: number };
		mempool_stats: { funded_txo_sum: number };
	};
	return BigInt(stats.chain_stats.funded_txo_sum + stats.mempool_stats.funded_txo_sum);
}

async function waitReceived(chain: 'ethereum' | 'bitcoin', address: string, amount: string) {
	const want = toBaseUnits(chain, amount);
	const until = Date.now() + 3 * 60_000;
	for (;;) {
		const got = await received(chain, address);
		if (got >= want || Date.now() > until) return expect(got).toBe(want);
		await new Promise((r) => setTimeout(r, 5000));
	}
}

/** What the phone does: sign a WebAuthn assertion over the payment's challenge. */
async function passkeyAct(paymentId: string, memberIndex: number, action: 'approve' | 'reject' | 'cancel') {
	const { challenge } = await api<{ challenge: string }>(`/passkey/challenge?paymentId=${paymentId}&action=${action}`);
	const clientDataJSON = new TextEncoder().encode(
		JSON.stringify({ type: 'webauthn.get', challenge, origin: 'https://example.test', crossOrigin: false }),
	);
	// rpIdHash ‖ flags (user present, user verified) ‖ sign counter
	const authenticatorData = Uint8Array.from([...sha256(new TextEncoder().encode('example.test')), 0x05, 0, 0, 0, 1]);
	const signed = Uint8Array.from([...authenticatorData, ...sha256(clientDataJSON)]);
	const der = p256.sign(signed, approverPasskey, { format: 'der', lowS: false });
	const b = (x: Uint8Array) => Buffer.from(x).toString('base64url');
	return api('/passkey/act', {
		paymentId,
		memberIndex,
		action,
		authenticatorData: b(authenticatorData),
		clientDataJSON: b(clientDataJSON),
		signature: b(der),
	});
}

async function waitFor(paymentId: string, done: (p: Payment) => boolean, minutes = 4): Promise<Payment> {
	const until = Date.now() + minutes * 60_000;
	for (;;) {
		const p = (await api<Payment[]>('/payments')).find((x) => x.id === paymentId);
		if (p && done(p)) return p;
		if (Date.now() > until) throw new Error(`Payment stuck: ${JSON.stringify(p)}`);
		await new Promise((r) => setTimeout(r, 3000));
	}
}

const RULES: RuleTemplate[] = [
	{ template: 'approved-recipients-only', name: 'Only pay approved suppliers', chains: ['solana', 'ethereum', 'bitcoin'] },
	// For one person only. It sits above the approval rule, so it decides first.
	{ template: 'per-payment-limit', name: 'Alex: no payment over 0.1 SOL', limits: { solana: '0.1' }, member: 0 },
	{ template: 'per-payment-limit', name: 'No single payment over 0.2 SOL', limits: { solana: '0.2', ethereum: '0.05', bitcoin: '0.001' } },
	{
		template: 'approval-over-threshold',
		name: 'Two approvals above 0.01 SOL',
		thresholds: { solana: '0.01', ethereum: '0.01', bitcoin: '0.0001' },
		approvals: 2,
	},
	{
		template: 'time-lock',
		name: 'Wait a minute above 0.005 SOL',
		thresholds: { solana: '0.005', ethereum: '0.005', bitcoin: '0.00005' },
		delaySeconds: 60,
	},
	{
		// A new name each run starts a new total: the organization is reused.
		template: 'spending-limit',
		name: `Hourly cap ${Date.now().toString(36)}`,
		limits: { solana: '0.03' },
		period: { kind: 'fixed', seconds: 3600 },
	},
	{
		// A calendar month in UTC, with a limit this test never reaches.
		template: 'spending-limit',
		name: `Monthly cap ${Date.now().toString(36)}`,
		limits: { solana: '5' },
		period: { kind: 'calendar', unit: 'month' },
	},
	{
		// Counts only what Sam asks for. Sam asks for nothing in this test.
		template: 'spending-limit',
		name: `Sam's day ${Date.now().toString(36)}`,
		limits: { solana: '0.001' },
		period: { kind: 'calendar', unit: 'day' },
		member: 1,
	},
];
const CAP = RULES[5].name;
const MONTH_CAP = RULES[6].name;
const SAMS_DAY = RULES[7].name;

describe('devnet, end to end', { timeout: 15 * 60_000 }, () => {
	let org: Organization;

	it('sets up the organization, rules, recipients and a passkey', async () => {
		let state = await api<{ organization: Organization | null }>('/state');
		if (!state.organization) {
			await act(admin, '/prepare/create-org', {
				admin: admin.publicKey.toBase58(),
				name: 'Test Treasury',
				members: [
					{ name: 'Alex (finance lead)', role: 'admin' },
					{ name: 'Sam (controller)', role: 'approver' },
					{ name: 'Robin (auditor)', role: 'auditor' },
				],
			});
			state = await api('/state');
		}
		org = state.organization!;
		expect(org.members.map((m) => m.role)).toEqual(['admin', 'approver', 'auditor']);
		expect(org.members[0].key).toBe(admin.publicKey.toBase58());

		await act(admin, '/prepare/rules', { admin: admin.publicKey.toBase58(), rules: RULES });
		await act(admin, '/prepare/recipients', {
			admin: admin.publicKey.toBase58(),
			recipients: [
				{ chain: 'solana', address: supplier.publicKey.toBase58(), name: 'Acme Supplies' },
				{ chain: 'ethereum', address: ethSupplier, name: 'Acme Supplies (ETH)' },
				{ chain: 'bitcoin', address: btcSupplier, name: 'Acme Supplies (BTC)' },
			],
		});

		// The approver registers a passkey on their phone; the admin accepts it.
		const spki = Uint8Array.from([...new Uint8Array(26), ...p256.getPublicKey(approverPasskey, false)]);
		const credentialId = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');
		await api('/passkey/register', { memberIndex: 1, credentialId, publicKey: Buffer.from(spki).toString('base64url') });
		expect((await api<{ credentialId: string }[]>('/passkey/pending')).map((p) => p.credentialId)).toContain(credentialId);
		await act(admin, '/prepare/accept-passkey', { admin: admin.publicKey.toBase58(), credentialId }, { credentialId });

		org = (await api<{ organization: Organization }>('/state')).organization;
		expect(org.rules.map((r) => r.name)).toEqual(RULES.map((r) => r.name));
		expect(org.recipients[0].name).toBe('Acme Supplies');
		expect(org.members[1].hasPasskey).toBe(true);
		expect(org.frozen).toBe(false);
	});

	const pay = async (draft: PaymentDraft) => {
		const { id, transaction } = await api<{ id: string; transaction: string; paymentId: string }>('/prepare/payment', {
			member: admin.publicKey.toBase58(),
			draft,
		}).then(async (r) => {
			paymentIds.push(r.paymentId);
			return r;
		});
		const tx = Transaction.from(Buffer.from(transaction, 'base64'));
		tx.partialSign(admin);
		await api('/submit', { id, transaction: tx.serialize({ requireAllSignatures: false }).toString('base64') });
		return paymentIds[paymentIds.length - 1];
	};
	const paymentIds: string[] = [];

	it('sends an allowed payment on Solana', async () => {
		const id = await pay({ chain: 'solana', to: supplier.publicKey.toBase58(), amount: '0.002', memo: 'Allowed' });
		const p = await waitFor(id, (x) => x.status === 'sent' || x.status === 'failed');
		expect(p.error).toBeNull();
		expect(p.status).toBe('sent');
		expect(await connection.getBalance(supplier.publicKey)).toBe(0.002 * LAMPORTS_PER_SOL);
	});

	it('holds a large payment until a second member approves with a passkey', async () => {
		const id = await pay({ chain: 'solana', to: supplier.publicKey.toBase58(), amount: '0.02', memo: 'Held' });
		let p = await waitFor(id, () => true);
		expect(p.status).toBe('needs-approval');
		expect(p.decision.ruleName).toBe('Two approvals above 0.01 SOL');
		expect(p.approvedBy).toEqual(['Alex (finance lead)']);

		expect(p.decision.timeLock).toEqual({ seconds: 60, ruleName: 'Wait a minute above 0.005 SOL' });
		expect(p.releaseAt).toBeNull();

		await passkeyAct(id, 1, 'approve');
		p = await waitFor(id, () => true);
		expect(p.status).toBe('waiting');
		expect(p.releaseAt! - Date.now()).toBeGreaterThan(40_000);
		const releaseAt = p.releaseAt!;

		p = await waitFor(id, (x) => x.status === 'sent' || x.status === 'failed');
		expect(p.error).toBeNull();
		expect(p.status).toBe('sent');
		expect(Date.now()).toBeGreaterThanOrEqual(releaseAt);
		expect(await connection.getBalance(supplier.publicKey)).toBe(0.022 * LAMPORTS_PER_SOL);
	});

	it('lets an approver cancel a payment during its wait, with a passkey', async () => {
		// 0.006 SOL: allowed at once, but over the 0.005 SOL time lock.
		const id = await pay({ chain: 'solana', to: supplier.publicKey.toBase58(), amount: '0.006', memo: 'Cancel me' });
		let p = await waitFor(id, () => true);
		expect(p.status).toBe('waiting');
		await passkeyAct(id, 1, 'cancel');
		p = await waitFor(id, () => true);
		expect(p.status).toBe('cancelled');
		expect(p.cancelledBy).toBe('Sam (controller)');
		// Still not sent after the wait would have ended.
		await new Promise((r) => setTimeout(r, Math.max(0, (p.releaseAt ?? 0) - Date.now()) + 20_000));
		p = await waitFor(id, () => true);
		expect(p.status).toBe('cancelled');
		expect(await connection.getBalance(supplier.publicKey)).toBe(0.022 * LAMPORTS_PER_SOL);
	});

	it('blocks a payment that would take the hour over the spending limit', async () => {
		const used = async () => (await api<{ organization: Organization }>('/state')).organization.spending.find((s) => s.ruleName === CAP)!;
		// 0.002 and 0.02 were sent; the cancelled 0.006 gave its amount back.
		let status = await used();
		expect(status).toMatchObject({ chain: 'solana', limit: '0.03', spent: '0.022', left: '0.008' });
		expect(status.periodEndsAt!).toBeGreaterThan(Date.now());

		const draft: PaymentDraft = { chain: 'solana', to: supplier.publicKey.toBase58(), amount: '0.009', memo: 'Over the cap' };
		expect(await api('/check', { draft })).toMatchObject({ outcome: 'block', ruleName: CAP, spendingLimit: { left: '0.008' } });
		const blocked = await waitFor(await pay(draft), () => true);
		expect(blocked.status).toBe('blocked');
		expect(blocked.decision).toMatchObject({ ruleName: CAP, spendingLimit: { left: '0.008', periodEndsAt: status.periodEndsAt } });
		// A blocked payment does not count.
		expect((await used()).spent).toBe('0.022');

		// A smaller payment still fits.
		const id = await pay({ chain: 'solana', to: supplier.publicKey.toBase58(), amount: '0.004', memo: 'Under the cap' });
		const p = await waitFor(id, (x) => x.status === 'sent' || x.status === 'failed');
		expect(p.error).toBeNull();
		expect(p.status).toBe('sent');
		status = await used();
		expect(status).toMatchObject({ spent: '0.026', left: '0.004' });

		// The monthly limit counted the same payments, and ends when the UTC month does.
		const month = (await api<{ organization: Organization }>('/state')).organization.spending.find((s) => s.ruleName === MONTH_CAP)!;
		const now = new Date();
		expect(month).toMatchObject({ spent: '0.026', left: '4.974', period: { kind: 'calendar', unit: 'month' } });
		expect(month.periodEndsAt).toBe(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
		expect(await connection.getBalance(supplier.publicKey)).toBe(0.026 * LAMPORTS_PER_SOL);
	});

	it("applies one person's limits only to what that person asks for", async () => {
		// Alex asked for every payment so far: Sam's limit of 0.001 SOL counted none of them.
		const sams = (await api<{ organization: Organization }>('/state')).organization.spending.find((s) => s.ruleName === SAMS_DAY)!;
		expect(sams).toMatchObject({ member: 1, limit: '0.001', spent: '0', left: '0.001', periodEndsAt: null });

		// The same payment is fine from Alex and over the limit from Sam.
		const small: PaymentDraft = { chain: 'solana', to: supplier.publicKey.toBase58(), amount: '0.002', memo: '' };
		expect(await api('/check', { member: org.members[0].key, draft: small })).toMatchObject({ outcome: 'allow' });
		expect(await api('/check', { member: org.members[1].key, draft: small })).toMatchObject({
			outcome: 'block',
			ruleName: SAMS_DAY,
			spendingLimit: { left: '0.001', periodEndsAt: null },
		});

		// Alex's own limit stops Alex below the 0.2 SOL limit for everyone, and would not stop Sam.
		const large: PaymentDraft = { chain: 'solana', to: supplier.publicKey.toBase58(), amount: '0.15', memo: 'Over my limit' };
		// From Sam it gets past Alex's limit, and is stopped later by the hourly limit for everyone.
		expect(await api('/check', { member: org.members[1].key, draft: large })).toMatchObject({ outcome: 'block', ruleName: CAP });
		expect(await api('/check', { member: org.members[0].key, draft: large })).toMatchObject({
			outcome: 'block',
			ruleName: 'Alex: no payment over 0.1 SOL',
		});
		const blocked = await waitFor(await pay(large), () => true);
		expect(blocked.status).toBe('blocked');
		expect(blocked.decision.ruleName).toBe('Alex: no payment over 0.1 SOL');
		expect(await connection.getBalance(supplier.publicKey)).toBe(0.026 * LAMPORTS_PER_SOL);
	});

	it('blocks a payment to an unknown address and names the rule', async () => {
		const stranger = Keypair.generate().publicKey.toBase58();
		const check = await api<{ outcome: string; ruleName: string }>('/check', {
			draft: { chain: 'solana', to: stranger, amount: '0.001', memo: '' },
		});
		expect(check).toMatchObject({ outcome: 'block', ruleName: 'Only pay approved suppliers' });
		const id = await pay({ chain: 'solana', to: stranger, amount: '0.001', memo: 'Blocked' });
		const p = await waitFor(id, () => true);
		expect(p.status).toBe('blocked');
		expect(p.decision.ruleName).toBe('Only pay approved suppliers');
	});

	// The same three flows on the other two networks, when the treasury holds
	// faucet coins there. `small` is under every threshold; `large` is over
	// the approval threshold and the time lock.
	const others: { chain: 'ethereum' | 'bitcoin'; to: string; stranger: string; small: string; large: string; total: string }[] = [
		{ chain: 'ethereum', to: ethSupplier, stranger: ethStranger, small: '0.0005', large: '0.011', total: '0.0115' },
		{ chain: 'bitcoin', to: btcSupplier, stranger: btcStranger, small: '0.00003', large: '0.00011', total: '0.00014' },
	];
	for (const o of others) {
		it(`sends, holds and blocks payments on ${o.chain}, when the treasury has coins there`, async (ctx) => {
			const balance = (await api<Balance[]>('/balances')).find((b) => b.chain === (o.chain as Chain))!;
			// Too few coins for the three payments and their network fees: skip.
			if (!balance.amount || Number(balance.amount) < Number(o.total) * 1.2) return ctx.skip();

			// Allowed: sent at once, and it arrives.
			let id = await pay({ chain: o.chain, to: o.to, amount: o.small, memo: 'Allowed' });
			let p = await waitFor(id, (x) => x.status === 'sent' || x.status === 'failed');
			expect(p.error).toBeNull();
			expect(p.status).toBe('sent');
			expect(p.txid).toBeTruthy();
			await waitReceived(o.chain, o.to, o.small);

			// Held: a second approval by passkey, then the time lock, then sent.
			id = await pay({ chain: o.chain, to: o.to, amount: o.large, memo: 'Held' });
			p = await waitFor(id, () => true);
			expect(p.status).toBe('needs-approval');
			expect(p.decision.timeLock?.seconds).toBe(60);
			await passkeyAct(id, 1, 'approve');
			p = await waitFor(id, () => true);
			expect(p.status).toBe('waiting');
			const releaseAt = p.releaseAt!;
			p = await waitFor(id, (x) => x.status === 'sent' || x.status === 'failed');
			expect(p.error).toBeNull();
			expect(p.status).toBe('sent');
			expect(Date.now()).toBeGreaterThanOrEqual(releaseAt);
			await waitReceived(o.chain, o.to, o.total);

			// Blocked: an address that is not on the list. Nothing is sent.
			id = await pay({ chain: o.chain, to: o.stranger, amount: o.small, memo: 'Blocked' });
			p = await waitFor(id, () => true);
			expect(p.status).toBe('blocked');
			expect(p.decision.ruleName).toBe('Only pay approved suppliers');
			expect(await received(o.chain, o.stranger)).toBe(0n);
		});
	}

	it('values payments in dollars with the Pyth price, and blocks when the price is old', async () => {
		const prices = await api<CoinPrice[]>('/coin-prices');
		const solPrice = prices.find((p) => p.chain === 'solana');
		// Pyth keeps the SOL price on devnet up to date; without it there is nothing to test.
		expect(solPrice?.fresh).toBe(true);
		const usd = solPrice!.usd;

		// New rules: no single payment worth over $0.10 on Solana or Ethereum,
		// and at most $0.15 a day on Solana.
		const stamp = Date.now().toString(36);
		const DOLLAR_LIMIT = 'No payment over 10 cents';
		const DOLLAR_DAY = `15 cents a day ${stamp}`;
		await act(admin, '/prepare/rules', {
			admin: admin.publicKey.toBase58(),
			rules: [
				{ template: 'approved-recipients-only', name: 'Only pay approved suppliers', chains: ['solana', 'ethereum', 'bitcoin'] },
				{ template: 'per-payment-limit', name: DOLLAR_LIMIT, limits: { solana: '0.1', ethereum: '0.1' }, unit: 'usd' },
				{ template: 'spending-limit', name: DOLLAR_DAY, limits: { solana: '0.15' }, period: { kind: 'calendar', unit: 'day' }, unit: 'usd' },
			] satisfies RuleTemplate[],
		});
		const saved = (await api<{ organization: Organization }>('/state')).organization;
		expect(saved.rules[1]).toMatchObject({ unit: 'usd', limits: { solana: '0.1', ethereum: '0.1' } });

		// A payment worth about 6 cents is sent, and the daily limit counts its dollar value.
		const before = await connection.getBalance(supplier.publicKey);
		const sixCents = (0.06 / usd).toFixed(6);
		const elevenCents = (0.11 / usd).toFixed(6);
		expect(await api('/check', { draft: { chain: 'solana', to: supplier.publicKey.toBase58(), amount: sixCents, memo: '' } })).toMatchObject({
			outcome: 'allow',
			noPrice: false,
		});
		let p = await waitFor(await pay({ chain: 'solana', to: supplier.publicKey.toBase58(), amount: sixCents, memo: 'Six cents' }), (x) => x.status === 'sent' || x.status === 'failed');
		expect(p.error).toBeNull();
		expect(p.status).toBe('sent');
		expect(await connection.getBalance(supplier.publicKey)).toBe(before + Math.round(Number(sixCents) * LAMPORTS_PER_SOL));
		const day = (await api<{ organization: Organization }>('/state')).organization.spending.find((s) => s.ruleName === DOLLAR_DAY)!;
		expect(day.unit).toBe('usd');
		expect(Number(day.spent)).toBeGreaterThan(0.055);
		expect(Number(day.spent)).toBeLessThan(0.065);

		// About 11 cents is over the single-payment limit.
		p = await waitFor(await pay({ chain: 'solana', to: supplier.publicKey.toBase58(), amount: elevenCents, memo: 'Eleven cents' }), () => true);
		expect(p.status).toBe('blocked');
		expect(p.decision).toMatchObject({ ruleName: DOLLAR_LIMIT, noPrice: false });

		// About 9.5 cents passes that limit, and would take the day over 15 cents.
		const nineCents = (0.095 / usd).toFixed(6);
		p = await waitFor(await pay({ chain: 'solana', to: supplier.publicKey.toBase58(), amount: nineCents, memo: 'Over the day' }), () => true);
		expect(p.status).toBe('blocked');
		expect(p.decision).toMatchObject({ ruleName: DOLLAR_DAY, noPrice: false, spendingLimit: { unit: 'usd' } });
		expect(Number(p.decision.spendingLimit!.left)).toBeCloseTo(0.15 - Number(day.spent), 5);
		expect(await connection.getBalance(supplier.publicKey)).toBe(before + Math.round(Number(sixCents) * LAMPORTS_PER_SOL));

		// Ethereum: when Pyth's ETH price on devnet is old, the console fetches a
		// newer one for the check, which needs PYTH_API_KEY. With one, the price is
		// fresh afterwards and the payment passes; without, it is blocked for want of a price.
		const ethBefore = prices.find((x) => x.chain === 'ethereum');
		const ethCheck = await api<RuleDecision>('/check', { draft: { chain: 'ethereum', to: ethSupplier, amount: '0.000001', memo: '' } });
		const ethPrice = (await api<CoinPrice[]>('/coin-prices')).find((x) => x.chain === 'ethereum');
		if (process.env.PYTH_API_KEY) expect(ethPrice?.fresh).toBe(true);
		if (ethBefore && !ethBefore.fresh && ethPrice?.fresh) expect(ethPrice.publishedAt).toBeGreaterThan(ethBefore.publishedAt);
		if (ethPrice?.fresh) expect(ethCheck).toMatchObject({ outcome: 'allow', noPrice: false });
		else expect(ethCheck).toMatchObject({ outcome: 'block', ruleName: DOLLAR_LIMIT, noPrice: true });
	});

	it('shows every rule, change and approval in the history', async () => {
		const history = await api<HistoryEntry[]>('/history');
		const kinds = new Set(history.map((h) => h.kind));
		for (const k of ['rules', 'recipients', 'passkey', 'payment', 'decision', 'cancel', 'sent']) expect(kinds).toContain(k);
		for (const h of history) expect(h.text).not.toMatch(/undefined|null|\[object/);
	});
});
