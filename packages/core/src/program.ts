/**
 * The client of our prototype rules program: addresses, instructions, and
 * readers that turn its accounts and events into the product's words.
 *
 * Only the pre-alpha implementation of the rules interface uses this file.
 * The screens never import it.
 */
import { BorshCoder, EventParser, type Idl } from '@anchor-lang/core';
import BN from 'bn.js';
import { PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, TransactionInstruction } from '@solana/web3.js';

import { bitcoinAddress, hash160, parseBitcoinAddress, scriptToAddress } from './chains/bitcoin.ts';
import { ethereumAddress, parseEthereumAddress } from './chains/ethereum.ts';
import { parseSolanaAddress, solanaAddress } from './chains/solana.ts';
import idlJson from './idl/treasury_rules.json' with { type: 'json' };
import type {
	ApprovedRecipient,
	Chain,
	HistoryEntry,
	LimitUnit,
	Member,
	Organization,
	Outcome,
	Payment,
	PaymentStatus,
	Role,
	RuleDecision,
	RuleTemplate,
	SpendingPeriod,
	SpendingStatus,
	Wallet,
} from './types.ts';
import { PRICE_MAX_AGE_SECONDS } from './types.ts';
import { CHAIN_BY_INDEX, CHAIN_INDEX, DECIMALS, fromBaseUnits, fromDollarUnits, SYMBOL, toBaseUnits, toDollarUnits } from './units.ts';

export const idl = idlJson as Idl;
export const coder = new BorshCoder(idl);

export const ROLE_CODE: Record<Role, number> = { admin: 0, approver: 1, auditor: 2 };
export const ROLE_BY_CODE: Role[] = ['admin', 'approver', 'auditor'];

const KIND_AMOUNT_ABOVE = 0;
const KIND_RECIPIENT_NOT_APPROVED = 1;
const KIND_EVERY_PAYMENT = 2;
const OUTCOME_CODE: Record<Outcome, number> = { allow: 0, 'needs-approval': 1, block: 2 };
const OUTCOME_BY_CODE: Outcome[] = ['allow', 'needs-approval', 'block'];
const OUTCOME_TIME_LOCK = 3;
const OUTCOME_SPENDING_LIMIT = 4;
const STATUS_BY_CODE: PaymentStatus[] = ['needs-approval', 'ready', 'blocked', 'rejected', 'signing', 'cancelled'];
const NO_TIME_LOCK = 255;
export const NO_RULE = 255;
export const FROZEN_RULE = 254;

export const WALLET_KIND_SOLANA = 0;
export const WALLET_KIND_SECP256K1 = 1;

export const SECP256R1_PROGRAM_ID = new PublicKey('Secp256r1SigVerify1111111111111111111111111');

// ── Text ──

export function textToBytes32(text: string): number[] {
	const bytes = new TextEncoder().encode(text);
	if (bytes.length > 32) throw new Error(`"${text}" is too long (at most 32 characters)`);
	const out = new Array<number>(32).fill(0);
	bytes.forEach((b, i) => (out[i] = b));
	return out;
}

export function bytes32ToText(bytes: number[] | Uint8Array): string {
	const arr = Uint8Array.from(bytes);
	const end = arr.indexOf(0);
	return new TextDecoder().decode(end === -1 ? arr : arr.slice(0, end));
}

// ── Addresses ──

export function orgAddress(programId: PublicKey, orgKey: PublicKey): PublicKey {
	return PublicKey.findProgramAddressSync([Buffer.from('org'), orgKey.toBuffer()], programId)[0];
}

export function walletAddress(programId: PublicKey, dwallet: PublicKey): PublicKey {
	return PublicKey.findProgramAddressSync([Buffer.from('wallet'), dwallet.toBuffer()], programId)[0];
}

export function paymentAddress(programId: PublicKey, org: PublicKey, index: bigint): PublicKey {
	const le = Buffer.alloc(8);
	le.writeBigUInt64LE(index);
	return PublicKey.findProgramAddressSync([Buffer.from('payment'), org.toBuffer(), le], programId)[0];
}

export function voucherAddress(programId: PublicKey, payment: PublicKey, index: number): PublicKey {
	return PublicKey.findProgramAddressSync(
		[Buffer.from('voucher'), payment.toBuffer(), Buffer.from([index])],
		programId,
	)[0];
}

export function cpiAuthority(programId: PublicKey): [PublicKey, number] {
	return PublicKey.findProgramAddressSync([Buffer.from('__ika_cpi_authority')], programId);
}

/** A recipient address as the rules program stores it. */
export function addressToBytes(chain: Chain, address: string): Uint8Array {
	switch (chain) {
		case 'solana':
			return parseSolanaAddress(address);
		case 'ethereum':
			return parseEthereumAddress(address);
		case 'bitcoin':
			return parseBitcoinAddress(address);
	}
}

export function bytesToAddress(chain: Chain, bytes: Uint8Array): string {
	switch (chain) {
		case 'solana':
			return solanaAddress(bytes);
		case 'ethereum': {
			const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
			return `0x${hex}`;
		}
		case 'bitcoin':
			return scriptToAddress(bytes);
	}
}

// ── Rules ──

function chainMask(chains: Chain[]): number {
	return chains.reduce((m, c) => m | (1 << CHAIN_INDEX[c]), 0);
}

function chainsOf(mask: number): Chain[] {
	return CHAIN_BY_INDEX.filter((_, i) => mask & (1 << i));
}

/** An amount in a limit's unit, as the rules program stores it. */
function toUnits(unit: LimitUnit, chain: Chain, amount: string): bigint {
	return unit === 'usd' ? toDollarUnits(amount) : toBaseUnits(chain, amount);
}

function fromUnits(unit: LimitUnit, chain: Chain, value: bigint): string {
	return unit === 'usd' ? fromDollarUnits(value) : fromBaseUnits(chain, value);
}

function limitsToBase(limits: Partial<Record<Chain, string>>, unit: LimitUnit = 'coin'): BN[] {
	return CHAIN_BY_INDEX.map((c) => new BN((limits[c] ? toUnits(unit, c, limits[c]!) : 0n).toString()));
}

function limitsFromBase(mask: number, limits: BN[], unit: LimitUnit = 'coin'): Partial<Record<Chain, string>> {
	const out: Partial<Record<Chain, string>> = {};
	chainsOf(mask).forEach((c) => (out[c] = fromUnits(unit, c, BigInt(limits[CHAIN_INDEX[c]].toString()))));
	return out;
}

/**
 * A limit in dollars is marked with 1 in the rule's delay number, which
 * limits do not otherwise use.
 */
const UNIT_DOLLARS = 1;

function unitFromProgram(delaySeconds: number): { unit?: 'usd' } {
	return delaySeconds === UNIT_DOLLARS ? { unit: 'usd' } : {};
}

// ── Dollar prices (Pyth) ──

/** Pyth's receiver program owns every price account the rules program accepts. */
export const PYTH_RECEIVER = new PublicKey('rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ');
/** Pyth's program whose price accounts Pyth itself keeps up to date. */
export const PYTH_PUSH_ORACLE = new PublicKey('pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT');
/** Pyth's ids for the dollar price of each chain's coin. */
export const PYTH_PRICE_ID: Record<Chain, string> = {
	solana: 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d',
	ethereum: 'ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace',
	bitcoin: 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43',
};

/** The price account Pyth keeps up to date for a chain's coin. */
export function pythPriceAccount(chain: Chain): PublicKey {
	const shard = Buffer.alloc(2);
	return PublicKey.findProgramAddressSync([shard, Buffer.from(PYTH_PRICE_ID[chain], 'hex')], PYTH_PUSH_ORACLE)[0];
}

/** A price as the rules program reads it: a coin costs `price * 10^exponent` dollars. */
export interface PythPrice {
	/** The price plus its stated error: limits value payments on the high side. */
	price: bigint;
	exponent: number;
	/** When it was published, in seconds. */
	publishedAt: number;
}

const PRICE_ACCOUNT_TAG = [34, 241, 35, 99, 157, 126, 244, 205];

/**
 * Read a Pyth price account the way the rules program does. Returns null
 * when it is not a fully verified price for this chain's coin.
 */
export function decodePythPrice(chain: Chain, owner: PublicKey, data: Uint8Array): PythPrice | null {
	const d = Buffer.from(data);
	if (!owner.equals(PYTH_RECEIVER) || d.length < 101) return null;
	if (!PRICE_ACCOUNT_TAG.every((b, i) => d[i] === b) || d[40] !== 1) return null;
	if (d.subarray(41, 73).toString('hex') !== PYTH_PRICE_ID[chain]) return null;
	const price = d.readBigInt64LE(73);
	if (price <= 0n) return null;
	return { price: price + d.readBigUInt64LE(81), exponent: d.readInt32LE(89), publishedAt: Number(d.readBigInt64LE(93)) };
}

/** Whether the rules program would use this price at `nowSeconds`. */
export function priceIsFresh(price: PythPrice, nowSeconds: number): boolean {
	return nowSeconds - price.publishedAt <= PRICE_MAX_AGE_SECONDS;
}

/** What an amount of a coin is worth in millionths of a dollar, rounded up, as the rules program computes it. */
export function dollarsFor(chain: Chain, amount: bigint, price: PythPrice): bigint {
	const product = amount * price.price;
	const shift = 6 + price.exponent - DECIMALS[chain];
	if (shift >= 0) return product * 10n ** BigInt(shift);
	const divisor = 10n ** BigInt(-shift);
	return (product + divisor - 1n) / divisor;
}

/** Whether a limit in dollars covers payments on this chain, so that a request needs the coin's price. */
export function needsPrice(rules: RuleTemplate[], chain: Chain): boolean {
	return rules.some(
		(r) => (r.template === 'per-payment-limit' || r.template === 'spending-limit') && r.unit === 'usd' && r.limits[chain] !== undefined,
	);
}

/** Dollars per whole coin, as a number for display. */
export function priceInDollars(price: PythPrice): number {
	return Number(price.price) * 10 ** price.exponent;
}

// The rules program stores a calendar period as 1, 2 or 3 where a fixed
// period has its length in seconds (60 or more).
const CALENDAR_UNITS = ['day', 'week', 'month'] as const;

function periodToProgram(period: SpendingPeriod): number {
	return period.kind === 'calendar' ? CALENDAR_UNITS.indexOf(period.unit) + 1 : period.seconds;
}

function periodFromProgram(seconds: number): SpendingPeriod {
	return seconds >= 1 && seconds <= 3 ? { kind: 'calendar', unit: CALENDAR_UNITS[seconds - 1] } : { kind: 'fixed', seconds };
}

/** When a period that started at `startMs` ends, in milliseconds. Calendar periods are in UTC. */
export function periodEnd(period: SpendingPeriod, startMs: number): number {
	if (period.kind === 'fixed') return startMs + period.seconds * 1000;
	const d = new Date(startMs);
	if (period.unit === 'day') return startMs + 86_400_000;
	if (period.unit === 'week') return startMs + 7 * 86_400_000;
	return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

/**
 * A limit for one member is stored in the rule's approvals number, which
 * limits do not otherwise use: 0 for everyone, else the member's index plus 1.
 */
function memberToProgram(member: number | undefined): number {
	return member === undefined ? 0 : member + 1;
}

function memberFromProgram(approvals: number): { member?: number } {
	return approvals > 0 ? { member: approvals - 1 } : {};
}

export function ruleToProgram(rule: RuleTemplate) {
	const base = {
		name: textToBytes32(rule.name),
		approvals: 0,
		delay_seconds: 0,
		period_seconds: 0,
		limits: [new BN(0), new BN(0), new BN(0)],
	};
	switch (rule.template) {
		case 'approved-recipients-only':
			return {
				...base,
				kind: KIND_RECIPIENT_NOT_APPROVED,
				chains: chainMask(rule.chains),
				outcome: OUTCOME_CODE.block,
			};
		case 'per-payment-limit':
			return {
				...base,
				kind: KIND_AMOUNT_ABOVE,
				chains: chainMask(Object.keys(rule.limits) as Chain[]),
				outcome: OUTCOME_CODE.block,
				approvals: memberToProgram(rule.member),
				delay_seconds: rule.unit === 'usd' ? UNIT_DOLLARS : 0,
				limits: limitsToBase(rule.limits, rule.unit ?? 'coin'),
			};
		case 'approval-over-threshold':
			return {
				...base,
				kind: KIND_AMOUNT_ABOVE,
				chains: chainMask(Object.keys(rule.thresholds) as Chain[]),
				outcome: OUTCOME_CODE['needs-approval'],
				approvals: rule.approvals,
				limits: limitsToBase(rule.thresholds),
			};
		case 'time-lock':
			return {
				...base,
				kind: KIND_AMOUNT_ABOVE,
				chains: chainMask(Object.keys(rule.thresholds) as Chain[]),
				outcome: OUTCOME_TIME_LOCK,
				delay_seconds: rule.delaySeconds,
				limits: limitsToBase(rule.thresholds),
			};
		case 'spending-limit':
			return {
				...base,
				kind: KIND_EVERY_PAYMENT,
				chains: chainMask(Object.keys(rule.limits) as Chain[]),
				outcome: OUTCOME_SPENDING_LIMIT,
				approvals: memberToProgram(rule.member),
				delay_seconds: rule.unit === 'usd' ? UNIT_DOLLARS : 0,
				period_seconds: periodToProgram(rule.period),
				limits: limitsToBase(rule.limits, rule.unit ?? 'coin'),
			};
	}
}

// biome-ignore lint: decoded Borsh structs are untyped
type Decoded = any;

export function ruleFromProgram(r: Decoded): RuleTemplate {
	const name = bytes32ToText(r.name);
	if (r.kind === KIND_RECIPIENT_NOT_APPROVED) {
		return { template: 'approved-recipients-only', name, chains: chainsOf(r.chains) };
	}
	if (r.outcome === OUTCOME_SPENDING_LIMIT) {
		return {
			template: 'spending-limit',
			name,
			limits: limitsFromBase(r.chains, r.limits, r.delay_seconds === UNIT_DOLLARS ? 'usd' : 'coin'),
			period: periodFromProgram(r.period_seconds),
			...memberFromProgram(r.approvals),
			...unitFromProgram(r.delay_seconds),
		};
	}
	if (r.outcome === OUTCOME_TIME_LOCK) {
		return { template: 'time-lock', name, thresholds: limitsFromBase(r.chains, r.limits), delaySeconds: r.delay_seconds };
	}
	if (r.outcome === OUTCOME_CODE['needs-approval']) {
		return {
			template: 'approval-over-threshold',
			name,
			thresholds: limitsFromBase(r.chains, r.limits),
			approvals: r.approvals,
		};
	}
	return {
		template: 'per-payment-limit',
		name,
		limits: limitsFromBase(r.chains, r.limits, r.delay_seconds === UNIT_DOLLARS ? 'usd' : 'coin'),
		...memberFromProgram(r.approvals),
		...unitFromProgram(r.delay_seconds),
	};
}

export function recipientToProgram(r: ApprovedRecipient) {
	const bytes = addressToBytes(r.chain, r.address);
	const address = new Array<number>(34).fill(0);
	bytes.forEach((b, i) => (address[i] = b));
	return { chain: CHAIN_INDEX[r.chain], len: bytes.length, address, name: textToBytes32(r.name) };
}

function recipientFromProgram(r: Decoded): ApprovedRecipient {
	const chain = CHAIN_BY_INDEX[r.chain];
	return {
		chain,
		address: bytesToAddress(chain, Uint8Array.from(r.address.slice(0, r.len))),
		name: bytes32ToText(r.name),
	};
}

/**
 * What the rules program will decide for a payment, computed the same way
 * (first matching rule decides; time locks and spending limits apply on
 * top). `requestedBy` is the index of the member asking: one member's
 * limits apply only to that member's requests. A preview only: the program
 * decides.
 */
export function previewDecision(
	org: Organization,
	requestedBy: number | null,
	chain: Chain,
	to: string,
	amount: bigint,
	now = Date.now(),
	price: PythPrice | null = null,
): RuleDecision {
	// What the payment is worth in dollars, when there is a recent price.
	const dollars = price && priceIsFresh(price, Math.floor(now / 1000)) ? dollarsFor(chain, amount, price) : null;
	const first = firstMatch(org, requestedBy, chain, to, amount, dollars);
	if (first.outcome === 'block') return first;
	// Spending limits apply to every payment the other rules let through.
	for (const s of org.spending) {
		if (s.chain !== chain || (s.member !== null && s.member !== requestedBy)) continue;
		const blocked = { outcome: 'block' as const, ruleName: s.ruleName, ruleIndex: s.ruleIndex, approvalsNeeded: 0, timeLock: null };
		const worth = s.unit === 'usd' ? dollars : amount;
		if (worth === null) return { ...blocked, spendingLimit: null, noPrice: true };
		const running = s.periodEndsAt !== null && s.periodEndsAt > now;
		const left = toUnits(s.unit, chain, running ? s.left : s.limit);
		if (worth > left) {
			return {
				...blocked,
				spendingLimit: { left: fromUnits(s.unit, chain, left), unit: s.unit, periodEndsAt: running ? s.periodEndsAt : null },
				noPrice: false,
			};
		}
	}
	return first;
}

function firstMatch(
	org: Organization,
	requestedBy: number | null,
	chain: Chain,
	to: string,
	amount: bigint,
	dollars: bigint | null,
): RuleDecision {
	if (org.frozen) {
		return {
			outcome: 'block',
			ruleName: 'Payments are frozen',
			ruleIndex: null,
			approvalsNeeded: 0,
			timeLock: null,
			spendingLimit: null,
			noPrice: false,
		};
	}
	// A dollar limit with no recent price cannot tell the payment is under it.
	const lacksPrice = (rule: RuleTemplate) => rule.template === 'per-payment-limit' && rule.unit === 'usd' && dollars === null;
	const toBytes = addressToBytes(chain, to);
	const sameBytes = (r: ApprovedRecipient) => {
		const b = addressToBytes(r.chain, r.address);
		return b.length === toBytes.length && b.every((x, i) => x === toBytes[i]);
	};
	const matches = (rule: RuleTemplate) => {
		const p = ruleToProgram(rule);
		if (rule.template === 'per-payment-limit' && rule.member !== undefined && rule.member !== requestedBy) return false;
		if (!(p.chains & (1 << CHAIN_INDEX[chain]))) return false;
		if (p.kind === KIND_RECIPIENT_NOT_APPROVED) return !org.recipients.some((r) => r.chain === chain && sameBytes(r));
		if (lacksPrice(rule)) return true;
		const worth = rule.template === 'per-payment-limit' && rule.unit === 'usd' ? dollars! : amount;
		return worth > BigInt(p.limits[CHAIN_INDEX[chain]].toString());
	};
	// Every matching time lock applies; the longest wins.
	let timeLock: RuleDecision['timeLock'] = null;
	for (const rule of org.rules) {
		if (rule.template === 'time-lock' && matches(rule) && (!timeLock || rule.delaySeconds > timeLock.seconds)) {
			timeLock = { seconds: rule.delaySeconds, ruleName: rule.name };
		}
	}
	// Otherwise the first matching rule decides.
	for (const [i, rule] of org.rules.entries()) {
		if (rule.template === 'time-lock' || rule.template === 'spending-limit' || !matches(rule)) continue;
		const p = ruleToProgram(rule);
		const outcome = OUTCOME_BY_CODE[p.outcome];
		return {
			outcome,
			ruleName: rule.name,
			ruleIndex: i,
			approvalsNeeded: outcome === 'needs-approval' ? p.approvals : 0,
			timeLock: outcome === 'block' ? null : timeLock,
			spendingLimit: null,
			noPrice: lacksPrice(rule),
		};
	}
	return { outcome: 'allow', ruleName: 'No rule matched', ruleIndex: null, approvalsNeeded: 0, timeLock, spendingLimit: null, noPrice: false };
}

// ── Accounts ──

export function decodeOrg(data: Buffer): Decoded {
	return coder.accounts.decode('Org', data);
}
export function decodeWallet(data: Buffer): Decoded {
	return coder.accounts.decode('OrgWallet', data);
}
export function decodePayment(data: Buffer): Decoded {
	return coder.accounts.decode('Payment', data);
}

export function walletFromProgram(address: PublicKey, w: Decoded): Wallet {
	const pk = Uint8Array.from(w.public_key);
	if (w.kind === WALLET_KIND_SOLANA) {
		return { id: address.toBase58(), chains: ['solana'], addresses: { solana: solanaAddress(pk.slice(0, 32)) } };
	}
	return {
		id: address.toBase58(),
		chains: ['ethereum', 'bitcoin'],
		addresses: { ethereum: ethereumAddress(pk), bitcoin: bitcoinAddress(pk) },
	};
}

export function orgFromProgram(
	address: PublicKey,
	o: Decoded,
	wallets: Wallet[],
	programId: PublicKey,
	upgradeAuthority: string | null,
): Organization {
	const members: Member[] = o.members.slice(0, o.member_count).map((m: Decoded, index: number) => ({
		index,
		name: bytes32ToText(m.name),
		role: ROLE_BY_CODE[m.role],
		key: m.key.toBase58(),
		hasPasskey: m.has_passkey,
	}));
	const now = Date.now();
	const spending: SpendingStatus[] = [];
	o.rules.slice(0, o.rule_count).forEach((rule: Decoded, ruleIndex: number) => {
		if (rule.outcome !== OUTCOME_SPENDING_LIMIT) return;
		for (const chain of chainsOf(rule.chains)) {
			const c = CHAIN_INDEX[chain];
			const unit: LimitUnit = rule.delay_seconds === UNIT_DOLLARS ? 'usd' : 'coin';
			const limit = BigInt(rule.limits[c].toString());
			const counted = BigInt(o.spending[ruleIndex].spent[c].toString());
			const period = periodFromProgram(rule.period_seconds);
			const endsAt = periodEnd(period, Number(o.spending[ruleIndex].started_at[c].toString()) * 1000);
			// Nothing counted, or the period is over: the next payment starts a new one.
			const running = counted > 0n && endsAt > now;
			const spent = running ? counted : 0n;
			spending.push({
				ruleIndex,
				ruleName: bytes32ToText(rule.name),
				member: rule.approvals > 0 ? rule.approvals - 1 : null,
				chain,
				unit,
				limit: fromUnits(unit, chain, limit),
				spent: fromUnits(unit, chain, spent),
				left: fromUnits(unit, chain, limit > spent ? limit - spent : 0n),
				period,
				periodEndsAt: running ? endsAt : null,
			});
		}
	});
	return {
		id: address.toBase58(),
		name: bytes32ToText(o.name),
		frozen: o.frozen,
		members,
		spending,
		rules: o.rules.slice(0, o.rule_count).map(ruleFromProgram),
		recipients: o.recipients.slice(0, o.recipient_count).map(recipientFromProgram),
		wallets,
		programAddress: programId.toBase58(),
		programUpgradeAuthority: upgradeAuthority,
	};
}

/** `limit_resets_at` on a payment that a dollar limit blocked for want of a recent price. */
const NO_PRICE = -1;

function decisionFrom(p: Decoded, org: Organization): RuleDecision {
	const ruleIndex = p.rule_index >= FROZEN_RULE ? null : p.rule_index;
	const outcome: Outcome =
		p.status === 2 ? 'block' : p.approvals_needed > 0 ? 'needs-approval' : 'allow';
	const timeLock =
		p.delay_rule_index === NO_TIME_LOCK ? null : { seconds: p.delay_seconds, ruleName: bytes32ToText(p.delay_rule_name) };
	// Only a spending limit records what was left when it blocked.
	const left = BigInt(p.limit_left.toString());
	const resetsAt = Number(p.limit_resets_at.toString());
	const chain = CHAIN_BY_INDEX[p.chain];
	const ruleName = bytes32ToText(p.rule_name);
	// The payment does not record the limit's unit: it is in dollars when
	// the rule that blocked it is still there and is in dollars.
	const rule = ruleIndex === null ? undefined : org.rules[ruleIndex];
	const unit: LimitUnit = rule?.template === 'spending-limit' && rule.name === ruleName && rule.unit === 'usd' ? 'usd' : 'coin';
	const spendingLimit =
		p.status === 2 && (left > 0n || resetsAt > 0)
			? { left: fromUnits(unit, chain, left), unit, periodEndsAt: resetsAt > 0 ? resetsAt * 1000 : null }
			: null;
	return {
		outcome,
		ruleName,
		ruleIndex,
		approvalsNeeded: p.approvals_needed,
		timeLock,
		spendingLimit,
		noPrice: p.status === 2 && resetsAt === NO_PRICE,
	};
}

function bitsToNames(bits: number, members: Member[]): string[] {
	return members.filter((m) => bits & (1 << m.index)).map((m) => m.name);
}

export function paymentFromProgram(address: PublicKey, p: Decoded, org: Organization): Payment {
	const chain = CHAIN_BY_INDEX[p.chain];
	const to = bytesToAddress(chain, Uint8Array.from(p.recipient.slice(0, p.recipient_len)));
	const listed = org.recipients.find((r) => r.chain === chain && r.address.toLowerCase() === to.toLowerCase());
	const status = STATUS_BY_CODE[p.status];
	const releaseAt = Number(p.release_at.toString()) > 0 ? Number(p.release_at.toString()) * 1000 : null;
	return {
		id: address.toBase58(),
		number: Number(p.index.toString()) + 1,
		chain,
		to,
		toName: listed?.name ?? null,
		amount: fromBaseUnits(chain, BigInt(p.amount.toString())),
		memo: bytes32ToText(p.memo),
		status: status === 'ready' && releaseAt !== null && releaseAt > Date.now() ? 'waiting' : status,
		decision: decisionFrom(p, org),
		requestedBy: org.members[p.proposer]?.name ?? `Member ${p.proposer + 1}`,
		approvedBy: bitsToNames(p.approvals, org.members),
		rejectedBy: bitsToNames(p.rejections, org.members),
		createdAt: Number(p.created_at.toString()) * 1000,
		releaseAt,
		cancelledBy: status === 'cancelled' ? (org.members[p.cancelled_by]?.name ?? null) : null,
		txid: null,
		explorerUrl: null,
		error: null,
	};
}

// ── Instructions ──

function instruction(
	programId: PublicKey,
	name: string,
	args: Record<string, unknown>,
	keys: { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[],
): TransactionInstruction {
	return new TransactionInstruction({ programId, keys, data: coder.instruction.encode(name, args) });
}

const w = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });

export interface MemberInitArgs {
	key: PublicKey;
	role: Role;
	name: string;
}

function memberInit(m: MemberInitArgs) {
	return { key: m.key, role: ROLE_CODE[m.role], name: textToBytes32(m.name) };
}

export const ix = {
	createOrg(
		programId: PublicKey,
		a: { orgKey: PublicKey; name: string; signerRequestKey: Uint8Array; members: MemberInitArgs[]; creator: PublicKey; payer: PublicKey },
	) {
		const org = orgAddress(programId, a.orgKey);
		return instruction(
			programId,
			'create_org',
			{
				org_key: a.orgKey,
				name: textToBytes32(a.name),
				signer_request_key: Array.from(a.signerRequestKey),
				members: a.members.map(memberInit),
			},
			[w(org), r(a.creator, true), w(a.payer, true), r(SystemProgram.programId)],
		);
	},
	addMember(programId: PublicKey, org: PublicKey, admin: PublicKey, member: MemberInitArgs) {
		return instruction(programId, 'add_member', { member: memberInit(member) }, [w(org), r(admin, true)]);
	},
	setMemberPasskey(programId: PublicKey, org: PublicKey, admin: PublicKey, memberIndex: number, passkey: Uint8Array) {
		return instruction(
			programId,
			'set_member_passkey',
			{ member_index: memberIndex, passkey: Array.from(passkey) },
			[w(org), r(admin, true)],
		);
	},
	setRules(programId: PublicKey, org: PublicKey, admin: PublicKey, rules: RuleTemplate[]) {
		return instruction(programId, 'set_rules', { new_rules: rules.map(ruleToProgram) }, [w(org), r(admin, true)]);
	},
	setRecipients(programId: PublicKey, org: PublicKey, admin: PublicKey, recipients: ApprovedRecipient[]) {
		return instruction(
			programId,
			'set_recipients',
			{ recipients: recipients.map(recipientToProgram) },
			[w(org), r(admin, true)],
		);
	},
	freeze(programId: PublicKey, org: PublicKey, member: PublicKey) {
		return instruction(programId, 'freeze', {}, [w(org), r(member, true)]);
	},
	unfreeze(programId: PublicKey, org: PublicKey, admin: PublicKey) {
		return instruction(programId, 'unfreeze', {}, [w(org), r(admin, true)]);
	},
	registerWallet(
		programId: PublicKey,
		a: { org: PublicKey; dwallet: PublicKey; dwalletOwner: PublicKey; admin: PublicKey; payer: PublicKey },
	) {
		return instruction(programId, 'register_wallet', {}, [
			r(a.org),
			w(walletAddress(programId, a.dwallet)),
			r(a.dwallet),
			r(a.dwalletOwner, true),
			r(a.admin, true),
			w(a.payer, true),
			r(SystemProgram.programId),
		]);
	},
	proposePayment(
		programId: PublicKey,
		a: {
			org: PublicKey;
			paymentIndex: bigint;
			wallet: PublicKey;
			proposer: PublicKey;
			payer: PublicKey;
			chain: Chain;
			recipient: Uint8Array;
			amount: bigint;
			memo: string;
			eth?: { chainId: number; maxPriorityFeePerGas: bigint; maxFeePerGas: bigint; gasLimit: bigint };
			btcFee?: bigint;
			/** The coin's Pyth price account, when a limit in dollars covers the payment. */
			price?: PublicKey;
		},
	) {
		const payment = paymentAddress(programId, a.org, a.paymentIndex);
		return {
			payment,
			instruction: instruction(
				programId,
				'propose_payment',
				{
					args: {
						chain: CHAIN_INDEX[a.chain],
						recipient: Buffer.from(a.recipient),
						amount: new BN(a.amount.toString()),
						memo: textToBytes32(a.memo),
						eth_chain_id: new BN(a.eth?.chainId ?? 0),
						eth_max_priority_fee_per_gas: new BN((a.eth?.maxPriorityFeePerGas ?? 0n).toString()),
						eth_max_fee_per_gas: new BN((a.eth?.maxFeePerGas ?? 0n).toString()),
						eth_gas_limit: new BN((a.eth?.gasLimit ?? 0n).toString()),
						btc_fee: new BN((a.btcFee ?? 0n).toString()),
					},
				},
				[
					w(a.org),
					r(a.wallet),
					w(payment),
					r(a.proposer, true),
					w(a.payer, true),
					r(SystemProgram.programId),
					...(a.price ? [r(a.price)] : []),
				],
			),
		};
	},
	decideWithKey(programId: PublicKey, org: PublicKey, payment: PublicKey, member: PublicKey, approve: boolean) {
		return instruction(programId, 'decide_with_key', { approve }, [w(org), w(payment), r(member, true)]);
	},
	decideWithPasskey(
		programId: PublicKey,
		org: PublicKey,
		payment: PublicKey,
		memberIndex: number,
		approve: boolean,
		clientDataJson: Uint8Array,
	) {
		return instruction(
			programId,
			'decide_with_passkey',
			{ member_index: memberIndex, approve, client_data_json: Buffer.from(clientDataJson) },
			[w(org), w(payment), r(SYSVAR_INSTRUCTIONS_PUBKEY)],
		);
	},
	cancelWithKey(programId: PublicKey, org: PublicKey, payment: PublicKey, member: PublicKey) {
		return instruction(programId, 'cancel_with_key', {}, [w(org), w(payment), r(member, true)]);
	},
	cancelWithPasskey(programId: PublicKey, org: PublicKey, payment: PublicKey, memberIndex: number, clientDataJson: Uint8Array) {
		return instruction(
			programId,
			'cancel_with_passkey',
			{ member_index: memberIndex, client_data_json: Buffer.from(clientDataJson) },
			[w(org), w(payment), r(SYSVAR_INSTRUCTIONS_PUBKEY)],
		);
	},
	executePayment(
		programId: PublicKey,
		a: {
			org: PublicKey;
			wallet: PublicKey;
			payment: PublicKey;
			dwallet: PublicKey;
			coordinator: PublicKey;
			ikaProgram: PublicKey;
			payer: PublicKey;
			solanaBlockhash?: Uint8Array;
			btcInputs?: { txid: Uint8Array; vout: number; value: bigint }[];
		},
	) {
		const [authority, bump] = cpiAuthority(programId);
		const voucherCount = a.btcInputs?.length || 1;
		const vouchers = Array.from({ length: voucherCount }, (_, i) => voucherAddress(programId, a.payment, i));
		return {
			vouchers,
			instruction: instruction(
				programId,
				'execute_payment',
				{
					args: {
						cpi_authority_bump: bump,
						solana_blockhash: Array.from(a.solanaBlockhash ?? new Uint8Array(32)),
						btc_inputs: (a.btcInputs ?? []).map((i) => ({
							txid: Array.from(i.txid),
							vout: i.vout,
							value: new BN(i.value.toString()),
						})),
					},
				},
				[
					r(a.org),
					w(a.wallet),
					w(a.payment),
					r(a.dwallet),
					r(a.coordinator),
					r(programId),
					r(authority),
					r(a.ikaProgram),
					w(a.payer, true),
					r(SystemProgram.programId),
					...vouchers.map((v) => w(v)),
				],
			),
		};
	},
};

/** The challenge a member's passkey signs to approve or reject a payment. */
export async function decisionChallenge(payment: PublicKey, approve: boolean): Promise<Uint8Array> {
	return actionChallenge(payment, approve ? 'approve' : 'reject');
}

export type PaymentAction = 'approve' | 'reject' | 'cancel';

/** The challenge a member's passkey signs for one action on one payment. */
export async function actionChallenge(payment: PublicKey, action: PaymentAction): Promise<Uint8Array> {
	const parts = [
		new TextEncoder().encode('treasury-console:v1:'),
		new TextEncoder().encode(`${action}:`),
		payment.toBytes(),
	];
	const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		all.set(p, o);
		o += p.length;
	}
	return new Uint8Array(await crypto.subtle.digest('SHA-256', all));
}

/** The secp256r1 precompile instruction that checks one passkey assertion. */
export function secp256r1Instruction(
	publicKey: Uint8Array,
	signature: Uint8Array,
	authenticatorData: Uint8Array,
	clientDataHash: Uint8Array,
): TransactionInstruction {
	const message = Uint8Array.from([...authenticatorData, ...clientDataHash]);
	const publicKeyOffset = 16;
	const signatureOffset = publicKeyOffset + 33;
	const messageOffset = signatureOffset + 64;
	const header = new DataView(new ArrayBuffer(16));
	header.setUint8(0, 1);
	header.setUint8(1, 0);
	[signatureOffset, 0xffff, publicKeyOffset, 0xffff, messageOffset, message.length, 0xffff].forEach((v, i) =>
		header.setUint16(2 + i * 2, v, true),
	);
	return new TransactionInstruction({
		programId: SECP256R1_PROGRAM_ID,
		keys: [],
		data: Buffer.from([...new Uint8Array(header.buffer), ...publicKey, ...signature, ...message]),
	});
}

// ── History ──

export function parseEvents(logs: string[]): { name: string; data: Decoded }[] {
	const parser = new EventParser(new PublicKey(idl.address), coder);
	return [...parser.parseLogs(logs)];
}

/**
 * Turn the program's events into sentences. The parser is told the program
 * id at run time, since each copy of the console deploys its own program.
 */
export function parseEventsFor(programId: PublicKey, logs: string[]): { name: string; data: Decoded }[] {
	const parser = new EventParser(programId, coder);
	return [...parser.parseLogs(logs)];
}

export function eventToHistory(
	event: { name: string; data: Decoded },
	members: Member[],
	at: number,
	signature: string,
): HistoryEntry | null {
	const d = event.data;
	const who = (i: number) => members[i]?.name ?? `Member ${i + 1}`;
	const base = { at, signature, paymentId: null as string | null };
	switch (event.name) {
		case 'OrgCreated':
			return { ...base, kind: 'organization', text: `Organization created with ${d.member_count} members`, by: null };
		case 'MemberAdded':
			return {
				...base,
				kind: 'member',
				text: `${bytes32ToText(d.name)} added as ${ROLE_BY_CODE[d.role]}`,
				by: who(d.by_member),
			};
		case 'MemberPasskeySet':
			return { ...base, kind: 'passkey', text: `Passkey added for ${who(d.member_index)}`, by: who(d.by_member) };
		case 'RulesChanged': {
			const names = d.rules.map((r: Decoded) => `"${bytes32ToText(r.name)}"`).join(', ');
			return {
				...base,
				kind: 'rules',
				text: d.rule_count === 0 ? 'All rules removed' : `Rules set: ${names}`,
				by: who(d.by_member),
			};
		}
		case 'RecipientsChanged': {
			const names = d.recipients.map((r: Decoded) => bytes32ToText(r.name)).join(', ');
			return {
				...base,
				kind: 'recipients',
				text: `Approved recipients set: ${names || 'none'}`,
				by: who(d.by_member),
			};
		}
		case 'FreezeChanged':
			return {
				...base,
				kind: 'freeze',
				text: d.frozen ? 'Payments frozen' : 'Payments unfrozen',
				by: who(d.by_member),
			};
		case 'WalletRegistered':
			return {
				...base,
				kind: 'wallet',
				text: d.kind === WALLET_KIND_SOLANA ? 'Solana wallet added' : 'Ethereum and Bitcoin wallet added',
				by: who(d.by_member),
			};
		case 'PaymentProposed': {
			const chain = CHAIN_BY_INDEX[d.chain];
			const amount = `${fromBaseUnits(chain, BigInt(d.amount.toString()))} ${SYMBOL[chain]}`;
			const rule = bytes32ToText(d.rule_name);
			const wait =
				d.status !== 2 && d.delay_seconds > 0
					? `; then waits ${formatDuration(d.delay_seconds)} under "${bytes32ToText(d.delay_rule_name)}"`
					: '';
			const outcome =
				d.status === 2
					? `blocked by "${rule}"`
					: d.status === 0
						? `held for approval by "${rule}"`
						: d.rule_index === NO_RULE
							? 'allowed'
							: `allowed by "${rule}"`;
			return {
				...base,
				paymentId: d.payment.toBase58(),
				kind: 'payment',
				text: `Payment #${Number(d.index.toString()) + 1} of ${amount} requested, ${outcome}${wait}`,
				by: who(d.by_member),
			};
		}
		case 'PaymentDecided':
			return {
				...base,
				paymentId: d.payment.toBase58(),
				kind: 'decision',
				text: `${d.approve ? 'Approved' : 'Rejected'}${d.via_passkey ? ' with a passkey' : ''} (${d.approvals} of ${d.approvals_needed} approvals)`,
				by: who(d.by_member),
			};
		case 'PaymentCancelled':
			return {
				...base,
				paymentId: d.payment.toBase58(),
				kind: 'cancel',
				text: `Cancelled${d.via_passkey ? ' with a passkey' : ''}; it will not be sent`,
				by: who(d.by_member),
			};
		case 'PaymentSigning':
			return {
				...base,
				paymentId: d.payment.toBase58(),
				kind: 'signing',
				text: 'Payment cleared by the rules and sent for signing',
				by: null,
			};
		default:
			return null;
	}
}

/** "1 hour", "90 minutes", "2 days": a wait in plain words. */
export function formatDuration(seconds: number): string {
	const units: [number, string][] = [
		[86400, 'day'],
		[3600, 'hour'],
		[60, 'minute'],
	];
	for (const [size, word] of units) {
		if (seconds >= size && seconds % size === 0) {
			const n = seconds / size;
			return `${n} ${word}${n === 1 ? '' : 's'}`;
		}
	}
	const minutes = Math.round(seconds / 60);
	return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

export { hash160 };
