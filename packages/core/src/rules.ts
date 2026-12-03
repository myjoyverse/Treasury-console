/**
 * THE RULES INTERFACE.
 *
 * Every screen, on the console and on the phone, talks to the rules through
 * this one interface, and nothing else. Today it is implemented on top of
 * our own prototype rules program on the ika devnet pre-alpha. When the
 * ika policy engine is available, a second implementation of this
 * interface replaces it, and the screens do not change.
 *
 * Keep chain and program details out of this file: it speaks in
 * organizations, members, rules, payments and approvals.
 */
import type {
	ApprovedRecipient,
	Balance,
	CoinPrice,
	HistoryEntry,
	Organization,
	Payment,
	PaymentDraft,
	Role,
	RuleDecision,
	RuleTemplate,
} from './types.ts';

/** Proof that a member approves or rejects one payment. */
export type Approval =
	| { kind: 'passkey'; memberIndex: number }
	| { kind: 'console' };

export interface NewMember {
	name: string;
	role: Role;
}

export interface TreasuryRules {
	// ── Reading ──
	getOrganization(): Promise<Organization | null>;
	getBalances(): Promise<Balance[]>;
	listPayments(): Promise<Payment[]>;
	getHistory(): Promise<HistoryEntry[]>;
	/** Each coin's dollar price as limits in dollars would use it right now. */
	getCoinPrices(): Promise<CoinPrice[]>;

	// ── Check and approve a payment ──
	/** What the rules would decide if the signed-in member asked, without sending anything. */
	checkPayment(draft: PaymentDraft): Promise<RuleDecision>;
	/** Ask to pay. The rules decide at once: ready, needs approval, or blocked. */
	submitPayment(draft: PaymentDraft): Promise<Payment>;
	approvePayment(paymentId: string, by: Approval): Promise<Payment>;
	rejectPayment(paymentId: string, by: Approval): Promise<Payment>;
	/** Stop an approved payment before it is sent, such as during its time lock. */
	cancelPayment(paymentId: string, by: Approval): Promise<Payment>;

	// ── Setting up ──
	createOrganization(name: string, members: NewMember[]): Promise<Organization>;
	addMember(member: NewMember): Promise<Organization>;
	/** Attach a passkey that a member created on their phone. */
	addPasskey(memberIndex: number, passkeyPublicKey: Uint8Array): Promise<Organization>;
	setRules(rules: RuleTemplate[]): Promise<Organization>;
	setApprovedRecipients(recipients: ApprovedRecipient[]): Promise<Organization>;
	freeze(): Promise<Organization>;
	unfreeze(): Promise<Organization>;
}
