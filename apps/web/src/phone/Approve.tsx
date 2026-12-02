import { type Payment, SYMBOL } from '@treasury/core';
import { useState } from 'react';

import { approxUsd, usePrices } from '../prices.ts';
import { phonePasskey, rules } from '../rules.ts';
import { chainName, ErrorNote, money, payee, useAction, usePoll, when } from '../ui.tsx';
import { Tick } from './Join.tsx';

/** The approver's phone: payments waiting for them, and one big decision at a time. */
export function Approve() {
	const saved = phonePasskey();
	const state = usePoll(() => rules.state(), 10_000);
	const payments = usePoll(() => rules.listPayments(), 4000);
	const [openId, setOpenId] = useState<string | null>(null);
	const [result, setResult] = useState<{ approve: boolean; payment: Payment } | null>(null);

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
		return (
			<main className="phone">
				<div className="done-mark">
					{result.approve && <Tick />}
					<h1 style={{ marginTop: '1rem' }}>{result.approve ? 'Approved' : 'Rejected'}</h1>
					<p className="muted" style={{ margin: '0.75rem auto 0' }}>
						{result.approve
							? `${money(p.chain, p.amount)} to ${payee(p)}. If this was the last approval needed, it is sent within a minute or two.`
							: `${money(p.chain, p.amount)} to ${payee(p)} will not be sent if enough people reject it.`}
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

	const waiting = (payments.data ?? []).filter(
		(p) => p.status === 'needs-approval' && !p.approvedBy.includes(member.name) && !p.rejectedBy.includes(member.name),
	);
	const open = waiting.find((p) => p.id === openId);
	if (open) {
		return (
			<Decision
				payment={open}
				memberIndex={member.index}
				frozen={org.frozen}
				onBack={() => setOpenId(null)}
				onDone={async (approve) => {
					await payments.reload();
					setResult({ approve, payment: open });
				}}
			/>
		);
	}

	return (
		<main className="phone">
			<div>
				<p className="who">
					{org.name} treasury, signed in as {member.name}
				</p>
				<h1 style={{ marginTop: '0.25rem' }}>{waiting.length === 0 ? 'Nothing to approve' : `${waiting.length} waiting for you`}</h1>
			</div>
			{waiting.length === 0 && <p className="muted">Payments that need your approval appear here. This page refreshes by itself.</p>}
			<div className="stack" style={{ '--gap': '0.75rem' } as React.CSSProperties}>
				{waiting.map((p) => (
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
								Requested by {p.requestedBy}, {when(p.createdAt)}
							</span>
						</span>
						<span>{money(p.chain, p.amount)}</span>
					</button>
				))}
			</div>
			<ErrorNote error={payments.error} />
		</main>
	);
}

function Decision({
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
	onDone: (approve: boolean) => Promise<void>;
}) {
	const prices = usePrices();
	const act = useAction();
	const [pending, setPending] = useState<boolean | null>(null);
	const decide = (approve: boolean) => {
		setPending(approve);
		void act.run(async () => {
			await (approve ? rules.approvePayment(p.id, { kind: 'passkey', memberIndex }) : rules.rejectPayment(p.id, { kind: 'passkey', memberIndex }));
			await onDone(approve);
		});
	};
	const needed = p.decision.approvalsNeeded;

	return (
		<main className="phone">
			<div>
				<button type="button" className="quiet" style={{ paddingLeft: 0 }} onClick={onBack}>
					All approvals
				</button>
			</div>
			<article className="receipt" aria-labelledby="pay-amount">
				<p className="small muted">Payment #{p.number} on {chainName(p.chain)}</p>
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
				<p className="why">Needs {needed} approvals because of the rule "{p.decision.ruleName}".</p>
				<div className="approvals" aria-label={`${p.approvedBy.length} of ${needed} approvals`}>
					{Array.from({ length: needed }, (_, i) => (
						<span key={i} className={i < p.approvedBy.length ? 'done' : ''} />
					))}
				</div>
				<p className="small muted" style={{ marginTop: '0.5rem' }}>
					Approved so far by {p.approvedBy.join(', ') || 'nobody'}. Requested by {p.requestedBy}
					{p.memo && `: "${p.memo}"`}.
				</p>
			</article>
			{frozen && <p className="notice">Payments are frozen. You can still approve; it is sent after an admin unfreezes.</p>}
			<ErrorNote error={act.error} />
			<div className="decide">
				<button type="button" disabled={act.busy} onClick={() => decide(true)}>
					{act.busy && pending ? 'Confirm on your phone…' : `Approve ${money(p.chain, p.amount)}`}
				</button>
				<button type="button" className="secondary" disabled={act.busy} onClick={() => decide(false)}>
					{act.busy && pending === false ? 'Confirm on your phone…' : 'Reject'}
				</button>
			</div>
		</main>
	);
}
