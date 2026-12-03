/**
 * The words the console and the rules module share. These types describe
 * the product, not the rules program: a later policy engine fills the same
 * shapes.
 */

export type Chain = 'solana' | 'ethereum' | 'bitcoin';
export const CHAINS: Chain[] = ['solana', 'ethereum', 'bitcoin'];

export type Role = 'admin' | 'approver' | 'auditor';

export interface Member {
	index: number;
	name: string;
	role: Role;
	/** The key the member signs with in the console, if any. */
	key: string;
	hasPasskey: boolean;
}

export interface Wallet {
	/** The record that ties the wallet to the organization. */
	id: string;
	/** Which chains this wallet pays on. */
	chains: Chain[];
	/** The address on each chain. */
	addresses: Partial<Record<Chain, string>>;
}

export interface ApprovedRecipient {
	chain: Chain;
	address: string;
	name: string;
}

/**
 * A rule as a finance lead sets it up. Amounts are decimal strings in each
 * coin's own unit, such as "0.5" for half an ETH. The two limits can instead
 * be in US dollars, such as "250" or "99.50": see `LimitUnit`.
 */
export type RuleTemplate =
	| {
			template: 'approved-recipients-only';
			name: string;
			chains: Chain[];
	  }
	| {
			template: 'per-payment-limit';
			name: string;
			limits: Partial<Record<Chain, string>>;
			/**
			 * Whose requests the limit applies to: a member's index. Left out, it
			 * applies to everyone.
			 */
			member?: number;
			/** Left out, the limits are in each coin's own unit. */
			unit?: 'usd';
	  }
	| {
			template: 'approval-over-threshold';
			name: string;
			thresholds: Partial<Record<Chain, string>>;
			approvals: number;
	  }
	| {
			/**
			 * A wait before large payments are sent, starting once they are fully
			 * approved. Time locks add to the other rules: every one that applies
			 * counts, and the longest wait wins.
			 */
			template: 'time-lock';
			name: string;
			thresholds: Partial<Record<Chain, string>>;
			/** From 60 seconds to 7 days. */
			delaySeconds: number;
	  }
	| {
			/**
			 * The most that can be paid out on a network per period, counted over
			 * every payment. Like time locks, spending limits add to the other rules.
			 */
			template: 'spending-limit';
			name: string;
			limits: Partial<Record<Chain, string>>;
			period: SpendingPeriod;
			/**
			 * Whose requests the limit counts: a member's index. Left out, it
			 * counts everyone's.
			 */
			member?: number;
			/** Left out, the limits are in each coin's own unit. */
			unit?: 'usd';
	  };

/**
 * What a limit's amounts are in. A limit in US dollars values each payment
 * with the coin's price at the moment it is requested, and blocks the
 * payment when there is no price from the last ten minutes.
 */
export type LimitUnit = 'coin' | 'usd';

/** A price older than this is not used for a dollar limit, in seconds. */
export const PRICE_MAX_AGE_SECONDS = 600;

/** A coin's dollar price as the rules program would read it right now. */
export interface CoinPrice {
	chain: Chain;
	/** Dollars per whole coin, on the high side of the price's stated error. */
	usd: number;
	/** When the price was published (milliseconds). */
	publishedAt: number;
	/** Whether it is recent enough for the rules to use. */
	fresh: boolean;
	/**
	 * When it is not fresh: whether the console can fetch a newer one at the
	 * next payment request.
	 */
	refreshable: boolean;
}

/**
 * How long a spending limit counts for. A fixed period starts with the first
 * payment counted in it and lasts 60 seconds to 30 days. A calendar period is
 * a day, a week starting on Monday, or a month, in UTC.
 */
export type SpendingPeriod = { kind: 'fixed'; seconds: number } | { kind: 'calendar'; unit: 'day' | 'week' | 'month' };

/** The shortest and longest time lock, in seconds. */
export const TIME_LOCK_MIN_SECONDS = 60;
export const TIME_LOCK_MAX_SECONDS = 7 * 24 * 60 * 60;

/** The shortest and longest spending period, in seconds. */
export const SPENDING_PERIOD_MIN_SECONDS = 60;
export const SPENDING_PERIOD_MAX_SECONDS = 30 * 24 * 60 * 60;

/** How much of one spending limit is used on one network, right now. */
export interface SpendingStatus {
	ruleIndex: number;
	ruleName: string;
	/** The member whose requests this limit counts; null when it counts everyone's. */
	member: number | null;
	chain: Chain;
	/** What `limit`, `spent` and `left` are in. */
	unit: LimitUnit;
	limit: string;
	spent: string;
	left: string;
	period: SpendingPeriod;
	/** When the running period ends (milliseconds); null when none is running. */
	periodEndsAt: number | null;
}

export type Outcome = 'allow' | 'needs-approval' | 'block';

export interface RuleDecision {
	outcome: Outcome;
	/** The name of the rule that decided, in the finance lead's words. */
	ruleName: string;
	/** Which rule decided, counted from 0; null when no rule matched. */
	ruleIndex: number | null;
	approvalsNeeded: number;
	/** The time lock that applies, if any: how long the payment waits once approved. */
	timeLock: { seconds: number; ruleName: string } | null;
	/**
	 * Set when a spending limit blocks the payment: what is left in the
	 * period, in the limit's unit, and when the period ends (null when no
	 * period is running).
	 */
	spendingLimit: { left: string; unit: LimitUnit; periodEndsAt: number | null } | null;
	/**
	 * A limit in dollars blocked the payment because there was no price from
	 * the last ten minutes to value it with.
	 */
	noPrice: boolean;
}

export interface PaymentDraft {
	chain: Chain;
	/** The address to pay, as the chain writes it. */
	to: string;
	/** In the coin's own unit, such as "0.25". */
	amount: string;
	memo: string;
}

export type PaymentStatus =
	| 'needs-approval'
	| 'ready'
	/** Fully approved, waiting out its time lock. */
	| 'waiting'
	| 'blocked'
	| 'rejected'
	| 'signing'
	| 'sent'
	| 'failed'
	/** Cancelled after approval, before it was sent. */
	| 'cancelled';

export interface Payment {
	id: string;
	number: number;
	chain: Chain;
	to: string;
	/** The approved recipient's name, when the address is on the list. */
	toName: string | null;
	amount: string;
	memo: string;
	status: PaymentStatus;
	decision: RuleDecision;
	requestedBy: string;
	approvedBy: string[];
	rejectedBy: string[];
	createdAt: number;
	/** When it may be sent (milliseconds), once fully approved; else null. */
	releaseAt: number | null;
	cancelledBy: string | null;
	/** The chain's transaction id once sent. */
	txid: string | null;
	explorerUrl: string | null;
	error: string | null;
}

export interface Organization {
	id: string;
	name: string;
	frozen: boolean;
	members: Member[];
	rules: RuleTemplate[];
	recipients: ApprovedRecipient[];
	wallets: Wallet[];
	/** Each spending limit's running total, per network. */
	spending: SpendingStatus[];
	/** Who can change the rules program itself, shown on the trust page. */
	programAddress: string;
	programUpgradeAuthority: string | null;
}

export interface Balance {
	chain: Chain;
	address: string;
	amount: string | null;
	error: string | null;
}

export type HistoryKind =
	| 'organization'
	| 'member'
	| 'passkey'
	| 'rules'
	| 'recipients'
	| 'freeze'
	| 'wallet'
	| 'payment'
	| 'decision'
	| 'cancel'
	| 'signing'
	| 'sent';

export interface HistoryEntry {
	kind: HistoryKind;
	/** One sentence a finance lead can read. */
	text: string;
	by: string | null;
	at: number;
	/** The Solana transaction that recorded it. */
	signature: string;
	paymentId: string | null;
}
