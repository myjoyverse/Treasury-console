/**
 * The console's one rules module: every screen goes through `rules`, an
 * implementation of the shared TreasuryRules interface. This one talks to
 * our prototype rules program through the backend. A later version for the
 * ika policy engine implements the same interface, and the screens stay
 * the same.
 *
 * How a change happens: the backend prepares it, this browser's console
 * key signs it, and the backend sends it (and pays the network fee).
 */
import {
	type ApprovedRecipient,
	type Approval,
	type Balance,
	type CoinPrice,
	type HistoryEntry,
	type NewMember,
	type Organization,
	type Payment,
	type PaymentDraft,
	type RuleDecision,
	type RuleTemplate,
	type TreasuryRules,
	type Wallet,
} from '@treasury/core';
import { Keypair, Transaction } from '@solana/web3.js';

// ── HTTP ──

export async function api<T>(path: string, body?: unknown): Promise<T> {
	const res = await fetch(`/api${path}`, {
		method: body === undefined ? 'GET' : 'POST',
		headers: { 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const json = (await res.json().catch(() => ({}))) as T & { error?: string };
	if (!res.ok) throw new Error(json.error ?? `The console's backend is not answering (${res.status}). Is \`npm run dev\` running?`);
	return json;
}

// ── This browser's console key ──
// A test key kept in this browser. It identifies the member using this console.

const KEY_STORAGE = 'treasury-console:key';

export function consoleKey(): Keypair {
	const saved = localStorage.getItem(KEY_STORAGE);
	if (saved) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(saved)));
	const k = Keypair.generate();
	localStorage.setItem(KEY_STORAGE, JSON.stringify(Array.from(k.secretKey)));
	return k;
}

export function exportConsoleKey(): string {
	consoleKey();
	return localStorage.getItem(KEY_STORAGE)!;
}

export function importConsoleKey(text: string): void {
	const k = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(text)));
	localStorage.setItem(KEY_STORAGE, JSON.stringify(Array.from(k.secretKey)));
}

// ── Passkeys (on the phone) ──

const b64u = (b: ArrayBuffer | Uint8Array) => {
	const bytes = b instanceof Uint8Array ? b : new Uint8Array(b);
	let s = '';
	for (const x of bytes) s += String.fromCharCode(x);
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromB64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

const PASSKEY_STORAGE = 'treasury-console:passkey';

export interface PhonePasskey {
	memberIndex: number;
	memberName: string;
	credentialId: string;
}

export function phonePasskey(): PhonePasskey | null {
	const s = localStorage.getItem(PASSKEY_STORAGE);
	return s ? (JSON.parse(s) as PhonePasskey) : null;
}

export async function createPasskey(memberIndex: number, memberName: string, orgName: string): Promise<void> {
	const credential = (await navigator.credentials.create({
		publicKey: {
			rp: { name: `${orgName} treasury` },
			user: { id: crypto.getRandomValues(new Uint8Array(16)), name: memberName, displayName: memberName },
			challenge: crypto.getRandomValues(new Uint8Array(32)),
			// P-256 only: the rules program checks passkey signatures on that curve.
			pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
			authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
			attestation: 'none',
		},
	})) as PublicKeyCredential | null;
	if (!credential) throw new Error('No passkey was created');
	const response = credential.response as AuthenticatorAttestationResponse;
	const spki = response.getPublicKey();
	if (!spki) throw new Error('This phone did not share the passkey. Try another browser.');
	const credentialId = b64u(credential.rawId);
	await api('/passkey/register', { memberIndex, credentialId, publicKey: b64u(spki) });
	localStorage.setItem(PASSKEY_STORAGE, JSON.stringify({ memberIndex, memberName, credentialId } satisfies PhonePasskey));
}

/** Approve, reject or cancel a payment with this phone's passkey. */
async function actWithPasskey(paymentId: string, memberIndex: number, action: 'approve' | 'reject' | 'cancel'): Promise<void> {
	const saved = phonePasskey();
	const { challenge } = await api<{ challenge: string }>(`/passkey/challenge?paymentId=${paymentId}&action=${action}`);
	const assertion = (await navigator.credentials.get({
		publicKey: {
			challenge: fromB64u(challenge),
			allowCredentials: saved ? [{ type: 'public-key', id: fromB64u(saved.credentialId) }] : [],
			userVerification: 'required',
		},
	})) as PublicKeyCredential | null;
	if (!assertion) throw new Error('The passkey did not answer');
	const r = assertion.response as AuthenticatorAssertionResponse;
	await api('/passkey/act', {
		paymentId,
		memberIndex,
		action,
		authenticatorData: b64u(r.authenticatorData),
		clientDataJSON: b64u(r.clientDataJSON),
		signature: b64u(r.signature),
	});
}

// ── The rules module ──

export interface ConsoleState {
	organization: Organization | null;
	wallets: Wallet[];
	programAddress: string;
	phoneUrl: string | null;
	phonePermanent: boolean;
}

export interface PendingPasskey {
	memberIndex: number;
	memberName: string;
	credentialId: string;
	createdAt: number;
}

class PrototypeRules implements TreasuryRules {
	private get me() {
		return consoleKey();
	}

	/** Prepare on the backend, sign here, send through the backend. */
	private async act(
		path: string,
		body: object,
		extra: object = {},
		onPrepared?: (r: Record<string, unknown>) => void,
	): Promise<string> {
		const prepared = await api<{ id: string; transaction: string } & Record<string, unknown>>(path, body);
		onPrepared?.(prepared);
		const { id, transaction } = prepared;
		const tx = Transaction.from(Uint8Array.from(atob(transaction), (c) => c.charCodeAt(0)));
		tx.partialSign(this.me);
		const signed = btoa(String.fromCharCode(...tx.serialize({ requireAllSignatures: false })));
		return (await api<{ signature: string }>('/submit', { id, transaction: signed, ...extra })).signature;
	}

	private async org(): Promise<Organization> {
		const o = await this.getOrganization();
		if (!o) throw new Error('The organization is not set up yet');
		return o;
	}

	private async payment(id: string): Promise<Payment> {
		const p = (await this.listPayments()).find((x) => x.id === id);
		if (!p) throw new Error('Payment not found');
		return p;
	}

	state = () => api<ConsoleState>('/state');
	pendingPasskeys = () => api<PendingPasskey[]>('/passkey/pending');

	getOrganization = async () => (await this.state()).organization;
	getBalances = () => api<Balance[]>('/balances');
	listPayments = () => api<Payment[]>('/payments');
	getHistory = () => api<HistoryEntry[]>('/history');
	getCoinPrices = () => api<CoinPrice[]>('/coin-prices');

	checkPayment = (draft: PaymentDraft) => api<RuleDecision>('/check', { member: this.me.publicKey.toBase58(), draft });

	async submitPayment(draft: PaymentDraft): Promise<Payment> {
		let paymentId = '';
		await this.act('/prepare/payment', { member: this.me.publicKey.toBase58(), draft }, {}, (r) => {
			paymentId = String(r.paymentId);
		});
		return this.payment(paymentId);
	}

	async approvePayment(paymentId: string, by: Approval): Promise<Payment> {
		await this.decide(paymentId, by, true);
		return this.payment(paymentId);
	}

	async rejectPayment(paymentId: string, by: Approval): Promise<Payment> {
		await this.decide(paymentId, by, false);
		return this.payment(paymentId);
	}

	private async decide(paymentId: string, by: Approval, approve: boolean) {
		if (by.kind === 'passkey') await actWithPasskey(paymentId, by.memberIndex, approve ? 'approve' : 'reject');
		else await this.act('/prepare/decide', { member: this.me.publicKey.toBase58(), paymentId, approve });
	}

	async cancelPayment(paymentId: string, by: Approval): Promise<Payment> {
		if (by.kind === 'passkey') await actWithPasskey(paymentId, by.memberIndex, 'cancel');
		else await this.act('/prepare/cancel', { member: this.me.publicKey.toBase58(), paymentId });
		return this.payment(paymentId);
	}

	async createOrganization(name: string, members: NewMember[]): Promise<Organization> {
		await this.act('/prepare/create-org', { admin: this.me.publicKey.toBase58(), name, members });
		return this.org();
	}

	async addMember(member: NewMember): Promise<Organization> {
		await this.act('/prepare/add-member', { admin: this.me.publicKey.toBase58(), member });
		return this.org();
	}

	/** Accept a passkey a member created on their phone (identified by its id). */
	async acceptPasskey(credentialId: string): Promise<Organization> {
		await this.act('/prepare/accept-passkey', { admin: this.me.publicKey.toBase58(), credentialId }, { credentialId });
		return this.org();
	}

	async addPasskey(memberIndex: number, _passkeyPublicKey: Uint8Array): Promise<Organization> {
		// In this prototype a passkey arrives from the phone and waits for an admin; see acceptPasskey.
		const pending = (await this.pendingPasskeys()).find((p) => p.memberIndex === memberIndex);
		if (!pending) throw new Error('This member has not created a passkey on their phone yet');
		return this.acceptPasskey(pending.credentialId);
	}

	async setRules(rules: RuleTemplate[]): Promise<Organization> {
		await this.act('/prepare/rules', { admin: this.me.publicKey.toBase58(), rules });
		return this.org();
	}

	async setApprovedRecipients(recipients: ApprovedRecipient[]): Promise<Organization> {
		await this.act('/prepare/recipients', { admin: this.me.publicKey.toBase58(), recipients });
		return this.org();
	}

	async freeze(): Promise<Organization> {
		await this.act('/prepare/freeze', { member: this.me.publicKey.toBase58() });
		return this.org();
	}

	async unfreeze(): Promise<Organization> {
		await this.act('/prepare/unfreeze', { admin: this.me.publicKey.toBase58() });
		return this.org();
	}
}

export const rules = new PrototypeRules();
