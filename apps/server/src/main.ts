/**
 * The console's backend API. It listens on this computer only; the web app's
 * dev server forwards /api to it (and, through a tunnel, so does the phone).
 *
 * The backend holds the devnet fee payer and the ika test seed. It never
 * signs as a member: member actions are prepared here, signed in the
 * browser, and sent back to /api/submit.
 */
import { existsSync, readFileSync } from 'node:fs';

import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';

import { type NewMember, type PaymentDraft, program as P, passkey } from '@treasury/core';
import { PublicKey } from '@solana/web3.js';

import { assertTestNetworks, env, paths, readJson, writeJson } from './config.ts';
import { hasDeployment, Treasury } from './treasury.ts';

interface PendingPasskey {
	memberIndex: number;
	memberName: string;
	credentialId: string;
	publicKey: string; // 33-byte compressed, base64
	createdAt: number;
}

const e = env();
assertTestNetworks(e);
if (!hasDeployment()) {
	console.error('Nothing is set up yet. Run `npm run setup` first.');
	process.exit(1);
}
const treasury = new Treasury();

const app = express();
app.use(cors({ origin: false }));
app.use(express.json({ limit: '256kb' }));

const b64u = (s: unknown, what: string): Uint8Array => {
	if (typeof s !== 'string' || !s) throw new HttpError(400, `Missing ${what}`);
	return Uint8Array.from(Buffer.from(s, 'base64url'));
};
const key = (s: unknown, what: string): PublicKey => {
	try {
		return new PublicKey(String(s));
	} catch {
		throw new HttpError(400, `Not a valid ${what}`);
	}
};

class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

type Handler = (req: Request) => Promise<unknown>;
const route = (fn: Handler) => async (req: Request, res: Response, next: NextFunction) => {
	try {
		res.json(await fn(req));
	} catch (err) {
		next(err);
	}
};

// ── Reading ──

/** The phone's address while `npm run phone` runs. */
function phone(): { phoneUrl: string | null; phonePermanent: boolean } {
	if (!existsSync(paths.phoneUrl)) return { phoneUrl: null, phonePermanent: false };
	const saved = JSON.parse(readFileSync(paths.phoneUrl, 'utf8')) as { url: string; permanent: boolean };
	return { phoneUrl: saved.url, phonePermanent: saved.permanent };
}

app.get(
	'/api/state',
	route(async () => ({
		organization: await treasury.organization(),
		wallets: treasury.walletsFromSetup(),
		programAddress: treasury.programId.toBase58(),
		...phone(),
	})),
);
app.get('/api/balances', route(() => treasury.balances()));
app.get('/api/payments', route(() => treasury.payments()));
app.get('/api/history', route(() => treasury.history()));
app.get('/api/coin-prices', route(() => treasury.coinPrices()));
app.post('/api/check', route((req) => treasury.checkPayment(req.body.draft as PaymentDraft, typeof req.body.member === 'string' ? req.body.member : null)));

// ── Member actions: prepare, sign in the browser, submit ──

app.post(
	'/api/prepare/create-org',
	route((req) =>
		treasury.prepareCreateOrg(key(req.body.admin, 'admin key'), String(req.body.name ?? ''), req.body.members as NewMember[]),
	),
);
app.post(
	'/api/prepare/add-member',
	route((req) => {
		const admin = key(req.body.admin, 'admin key');
		const m = req.body.member as NewMember;
		// Members added later approve with a passkey, so their console key is a placeholder.
		const placeholder = PublicKey.unique();
		return treasury.prepareAdmin(admin, (org) =>
			P.ix.addMember(treasury.programId, org, admin, { key: placeholder, role: m.role, name: m.name }),
		);
	}),
);
app.post(
	'/api/prepare/accept-passkey',
	route(async (req) => {
		const admin = key(req.body.admin, 'admin key');
		const pending = readJson<PendingPasskey[]>(paths.passkeys, []);
		const p = pending.find((x) => x.credentialId === req.body.credentialId);
		if (!p) throw new HttpError(404, 'That passkey request is gone. Ask the member to try again.');
		const prepared = await treasury.prepareAdmin(admin, (org) =>
			P.ix.setMemberPasskey(treasury.programId, org, admin, p.memberIndex, Buffer.from(p.publicKey, 'base64')),
		);
		return prepared;
	}),
);
app.post(
	'/api/prepare/rules',
	route((req) => {
		const admin = key(req.body.admin, 'admin key');
		return treasury.prepareAdmin(admin, (org) => P.ix.setRules(treasury.programId, org, admin, req.body.rules));
	}),
);
app.post(
	'/api/prepare/recipients',
	route((req) => {
		const admin = key(req.body.admin, 'admin key');
		return treasury.prepareAdmin(admin, (org) => P.ix.setRecipients(treasury.programId, org, admin, req.body.recipients));
	}),
);
app.post(
	'/api/prepare/freeze',
	route((req) => {
		const member = key(req.body.member, 'member key');
		return treasury.prepareAdmin(member, (org) => P.ix.freeze(treasury.programId, org, member));
	}),
);
app.post(
	'/api/prepare/unfreeze',
	route((req) => {
		const admin = key(req.body.admin, 'admin key');
		return treasury.prepareAdmin(admin, (org) => P.ix.unfreeze(treasury.programId, org, admin));
	}),
);
app.post(
	'/api/prepare/payment',
	route((req) => treasury.prepareSubmitPayment(key(req.body.member, 'member key'), req.body.draft as PaymentDraft)),
);
app.post(
	'/api/prepare/decide',
	route((req) => {
		const member = key(req.body.member, 'member key');
		const payment = key(req.body.paymentId, 'payment');
		return treasury.prepareAdmin(member, (org) =>
			P.ix.decideWithKey(treasury.programId, org, payment, member, Boolean(req.body.approve)),
		);
	}),
);
app.post(
	'/api/prepare/cancel',
	route((req) => {
		const member = key(req.body.member, 'member key');
		const payment = key(req.body.paymentId, 'payment');
		return treasury.prepareAdmin(member, (org) => P.ix.cancelWithKey(treasury.programId, org, payment, member));
	}),
);
app.post(
	'/api/submit',
	route(async (req) => {
		const signature = await treasury.submit(String(req.body.id), String(req.body.transaction));
		// A passkey the admin just accepted is no longer pending.
		if (req.body.credentialId) {
			const pending = readJson<PendingPasskey[]>(paths.passkeys, []);
			writeJson(
				paths.passkeys,
				pending.filter((p) => p.credentialId !== req.body.credentialId),
			);
		}
		return { signature };
	}),
);

// ── The phone: passkeys ──

/** A member created a passkey on their phone. It waits here until an admin accepts it. */
app.post(
	'/api/passkey/register',
	route(async (req) => {
		const org = await treasury.organization();
		if (!org) throw new HttpError(409, 'Create the organization first');
		const memberIndex = Number(req.body.memberIndex);
		const member = org.members[memberIndex];
		if (!member) throw new HttpError(404, 'No such member');
		const credentialId = String(req.body.credentialId ?? '');
		if (!credentialId) throw new HttpError(400, 'Missing passkey id');
		const compressed = passkey.compressedFromSpki(b64u(req.body.publicKey, 'public key'));
		const pending = readJson<PendingPasskey[]>(paths.passkeys, []).filter((p) => p.memberIndex !== memberIndex);
		pending.push({
			memberIndex,
			memberName: member.name,
			credentialId,
			publicKey: Buffer.from(compressed).toString('base64'),
			createdAt: Date.now(),
		});
		writeJson(paths.passkeys, pending);
		return { ok: true };
	}),
);
app.get(
	'/api/passkey/pending',
	route(async () => readJson<PendingPasskey[]>(paths.passkeys, []).map(({ publicKey: _, ...rest }) => rest)),
);
const ACTIONS: P.PaymentAction[] = ['approve', 'reject', 'cancel'];
const action = (v: unknown): P.PaymentAction => {
	if (!ACTIONS.includes(v as P.PaymentAction)) throw new HttpError(400, 'Unknown action');
	return v as P.PaymentAction;
};

/** The bytes a passkey signs to approve, reject or cancel one payment. */
app.get(
	'/api/passkey/challenge',
	route(async (req) => {
		const challenge = await P.actionChallenge(key(req.query.paymentId, 'payment'), action(req.query.action));
		return { challenge: Buffer.from(challenge).toString('base64url') };
	}),
);
app.post(
	'/api/passkey/act',
	route(async (req) => {
		const signature = await treasury.actWithPasskey({
			paymentId: key(req.body.paymentId, 'payment').toBase58(),
			memberIndex: Number(req.body.memberIndex),
			action: action(req.body.action),
			authenticatorData: b64u(req.body.authenticatorData, 'authenticator data'),
			clientDataJson: b64u(req.body.clientDataJSON, 'client data'),
			signature: passkey.compactLowS(b64u(req.body.signature, 'signature')),
		});
		return { signature };
	}),
);

// ── Errors in plain words ──

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
	console.error(err);
	const status = err instanceof HttpError ? err.status : 500;
	res.status(status).json({ error: plainError(err.message) });
});

/** Turn program errors into sentences a finance lead can act on. */
function plainError(message: string): string {
	const known: Record<string, string> = {
		NotAllowedForRole: 'Your role does not allow this.',
		UnknownMember: 'This key is not a member of the organization.',
		Frozen: 'Payments are frozen. An admin must unfreeze them first.',
		AlreadyDecided: 'This member already approved or rejected this payment.',
		NotAwaitingApproval: 'This payment is no longer waiting for approval.',
		InvalidRecipient: 'That address is not valid for this network.',
		InvalidRule: 'One of the rules is incomplete.',
		FeeTooHigh: 'Network fees are unusually high right now. Try again later.',
		InsufficientFunds: 'The wallet does not hold enough for this payment and its fee.',
		ChallengeMismatch: 'The passkey approval was for a different payment or action.',
		PasskeyMismatch: 'That passkey does not belong to this member.',
		TimeLocked: 'This payment is still in its waiting period.',
		NotCancellable: 'Only an approved payment that has not been sent yet can be cancelled.',
	};
	for (const [code, text] of Object.entries(known)) if (message.includes(code)) return text;
	return message.split('\n')[0];
}

// ── The executor: carries out payments once the rules allow them ──

setInterval(() => void treasury.runExecutor(), 15_000);
void treasury.runExecutor();

app.listen(e.port, '127.0.0.1', () => {
	console.log(`Treasury backend on http://127.0.0.1:${e.port} (Solana devnet, Sepolia, Bitcoin testnet4)`);
});
