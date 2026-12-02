import { type Payment, SYMBOL } from '@treasury/core';
import { useState } from 'react';

import { approxUsd, usePrices } from '../prices.ts';
import { phonePasskey, rules } from '../rules.ts';
import { chainName, duration, ErrorNote, money, payee, SendsAt, useAction, usePoll, when } from '../ui.tsx';
import { Tick } from './Join.tsx';

type Action = 'approve' | 'reject' | 'cancel';

/** The approver's phone: payments waiting for them, and one big decision at a time. */
export function Approve() {
	const saved = phonePasskey();
	const state = usePoll(() => rules.state(), 10_000);
	const payments = usePoll(() => rules.listPayments(), 4000);
	const [openId, setOpenId] = useState<string | null>(null);
	const [result, setResult] = useState<{ action: Action; payment: Payment } | null>(null);

	const org = state.data?.organization;
	const member = saved && org ? org.members[saved.memberIndex] : null;

	if (!saved) {
		return (
			<main className="phone">
				<h1>Set up this phone first</h1>
				<p>Ask an admin to show you your code on the People page of the console, and scan it with this phone.</p>
			</main>
		);
	}
	if (!org || !member) {
		return (
			<main className="phone">
				<ErrorNote error={state.error ?? payments.error} />
				<p className="muted">Loading…</p>
			</main>
		);
	}
	if (!member.hasPasskey) {
		return (
			<main className="phone">
				<p className="who">{org.name} treasury</p>
				<h1>Waiting for your admin</h1>
				<p>Your passkey is created. An admin needs to accept it in the console before you can approve payments.</p>
			</main>
		);
	}

	if (result) {
		const p = result.payment;
		const lock = p.decision.timeLock;
		const text = {
			approve: lock
				? `${money(p.chain, p.amount)} to ${payee(p)}. Once fully approved, it waits ${duration(lock.seconds)} before it is sent.`
				: `${money(p.chain, p.amount)} to ${payee(p)}. If this was the last approval needed, it is sent within a minute or two.`,
			reject: `${money(p.chain, p.amount)} to ${payee(p)} will not be sent if enough people reject it.`,
			cancel: `${money(p.chain, p.amount)} to ${payee(p)} will not be sent.`,
		}[result.action];
		return (
			<main className="phone">
				<div className="done-mark">
					{result.action === 'approve' && <Tick />}
					<h1 style={{ marginTop: '1rem' }}>{{ approve: 'Approved', reject: 'Rejected', cancel: 'Payment cancelled' }[result.action]}</h1>
					<p className="muted" style={{ margin: '0.75rem auto 0' }}>
						{text}
					</p>
				</div>
				<div className="decide">
					<button type="button" className="secondary" onClick={() => (setResult(null), setOpenId(null))}>
						Back to approvals
					</button>
				</div>
			</main>
		);
	}

	const all = payments.data ?? [];
	const toApprove = all.filter(
		(p) => p.status === 'needs-approval' && !p.approvedBy.includes(member.name) && !p.rejectedBy.includes(member.name),
	);
	const toSend = all.filter((p) => p.status === 'waiting');
	const open = [...toApprove, ...toSend].find((p) => p.id === openId);
	if (open) {
		return (
			<PaymentView
				payment={open}
				memberIndex={member.index}
				frozen={org.frozen}
				onBack={() => setOpenId(null)}
				onDone={async (action) => {
					await payments.reload();
					setResult({ action, payment: open });
				}}
			/>
		);
	}

	const row = (p: Payment, sub: React.ReactNode) => (
		<button
			key={p.id}
			type="button"
			className="secondary"
			style={{ justifyContent: 'space-between', width: '100%', padding: '1rem 1.25rem', textAlign: 'left', borderColor: 'var(--line)', background: 'var(--sheet)' }}
			onClick={() => setOpenId(p.id)}
		>
			<span>
				{payee(p)}
				<span className="small muted" style={{ display: 'block', fontWeight: 400 }}>
					{sub}
				</span>
			</span>
			<span style={{ whiteSpace: 'nowrap' }}>{money(p.chain, p.amount)}</span>
		</button>
	);

	return (
		<main className="phone">
			<div>
				<p className="who">
					{org.name} treasury, signed in as {member.name}
				</p>
				<h1 style={{ marginTop: '0.25rem' }}>{toApprove.length === 0 ? 'Nothing to approve' : `${toApprove.length} waiting for you`}</h1>
			</div>
			{org.frozen && <p className="notice">Payments are frozen. Approvals are paused until an admin unfreezes.</p>}
			{toApprove.length === 0 && <p className="muted">Payments that need your approval appear here. This page refreshes by itself.</p>}
			<div className="stack" style={{ '--gap': '0.75rem' } as React.CSSProperties}>
				{toApprove.map((p) => row(p, `Requested by ${p.requestedBy}, ${when(p.createdAt)}`))}
			</div>
			{toSend.length > 0 && (
				<>
					<h2>Approved, waiting to send</h2>
					<p className="small muted" style={{ marginTop: '-1rem' }}>
						You can cancel any of these until it is sent.
					</p>
					<div className="stack" style={{ '--gap': '0.75rem' } as React.CSSProperties}>
						{toSend.map((p) => row(p, p.releaseAt ? <SendsAt at={p.releaseAt} /> : 'Waiting'))}
					</div>
				</>
			)}
			<ErrorNote error={payments.error} />
		</main>
	);
}

function PaymentView({
	payment: p,
	memberIndex,
	frozen,
	onBack,
	onDone,
}: {
	payment: Payment;
	memberIndex: number;
	frozen: boolean;
	onBack: () => void;
	onDone: (action: Action) => Promise<void>;
}) {
	const prices = usePrices();
	const act = useAction();
	const [pending, setPending] = useState<Action | null>(null);
	const by = { kind: 'passkey' as const, memberIndex };
	const run = (action: Action) => {
		setPending(action);
		void act.run(async () => {
			if (action === 'approve') await rules.approvePayment(p.id, by);
			else if (action === 'reject') await rules.rejectPayment(p.id, by);
			else await rules.cancelPayment(p.id, by);
			await onDone(action);
		});
	};
	const label = (action: Action, text: string) => (act.busy && pending === action ? 'Confirm on your phone…' : text);
	const needed = p.decision.approvalsNeeded;
	const lock = p.decision.timeLock;
	const waiting = p.status === 'waiting';

	return (
		<main className="phone">
			<div>
				<button type="button" className="quiet" style={{ paddingLeft: 0 }} onClick={onBack}>
					All approvals
				</button>
			</div>
			<article className="receipt" aria-labelledby="pay-amount">
				<p className="small muted">
					Payment #{p.number} on {chainName(p.chain)}
				</p>
				<div className="amount" id="pay-amount" style={{ marginTop: '0.5rem' }}>
					{p.amount} <small>{SYMBOL[p.chain]}</small>
				</div>
				<div className="small muted">{approxUsd(prices, p.chain, p.amount)}</div>
				<div className="to">
					to <strong>{p.toName ?? 'an address not on the approved list'}</strong>
				</div>
				<p className="mono small muted" style={{ marginTop: '0.25rem' }}>
					{p.to}
				</p>
				{waiting && p.releaseAt ? (
					<p className="why">
						Approved. <SendsAt at={p.releaseAt} />
						{lock && `, because of the rule "${lock.ruleName}"`}.
					</p>
				) : (
					<>
						<p className="why">
							Needs {needed} approvals because of the rule "{p.decision.ruleName}".
							{lock && ` Then it waits ${duration(lock.seconds)} before it is sent.`}
						</p>
						<div className="approvals" aria-label={`${p.approvedBy.length} of ${needed} approvals`}>
							{Array.from({ length: needed }, (_, i) => (
								<span key={i} className={i < p.approvedBy.length ? 'done' : ''} />
							))}
						</div>
					</>
				)}
				<p className="small muted" style={{ marginTop: '0.5rem' }}>
					Approved {waiting ? '' : 'so far '}by {p.approvedBy.join(', ') || 'nobody'}. Requested by {p.requestedBy}
					{p.memo && `: "${p.memo}"`}.
				</p>
			</article>
			<ErrorNote error={act.error} />
			<div className="decide">
				{waiting ? (
					<button type="button" className="danger" disabled={act.busy} onClick={() => run('cancel')}>
						{label('cancel', 'Cancel this payment')}
					</button>
				) : (
					<>
						<button type="button" disabled={act.busy || frozen} onClick={() => run('approve')}>
							{label('approve', `Approve ${money(p.chain, p.amount)}`)}
						</button>
						<button type="button" className="secondary" disabled={act.busy || frozen} onClick={() => run('reject')}>
							{label('reject', 'Reject')}
						</button>
					</>
				)}
			</div>
		</main>
	);
}
