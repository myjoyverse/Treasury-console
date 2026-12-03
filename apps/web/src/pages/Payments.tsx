import { type Chain, CHAINS, type Payment, type PaymentDraft, type RuleDecision, SYMBOL } from '@treasury/core';
import { useEffect, useState } from 'react';

import { useConsole } from '../App.tsx';
import { approxUsd, usePrices } from '../prices.ts';
import { rules } from '../rules.ts';
import {
	chainName,
	dollars,
	duration,
	ErrorNote,
	limitMoney,
	Link,
	money,
	navigate,
	PageHead,
	payee,
	SendsAt,
	StatusWord,
	useAction,
	usePoll,
	when,
} from '../ui.tsx';

export function Payments() {
	const id = location.pathname.split('/')[2];
	const payments = usePoll(() => rules.listPayments(), 4000);
	if (id) {
		const p = payments.data?.find((x) => x.id === id);
		return p ? <PaymentDetail payment={p} reload={payments.reload} /> : <p className="muted">Loading…</p>;
	}
	return (
		<>
			<PageHead title="Payments">Ask for a payment and the rules decide at once: send it, hold it for approval, or block it.</PageHead>
			<section className="section">
				<NewPayment onSent={payments.reload} />
			</section>
			<section className="section">
				<h2>All payments</h2>
				<ErrorNote error={payments.error} />
				{payments.data && payments.data.length === 0 ? (
					<p className="muted">No payments yet. Your first request appears here.</p>
				) : (
					<table>
						<thead>
							<tr>
								<th>#</th>
								<th>To</th>
								<th className="num">Amount</th>
								<th>Status</th>
								<th>Requested</th>
							</tr>
						</thead>
						<tbody>
							{(payments.data ?? []).map((p) => (
								<tr key={p.id} className="clickable" onClick={() => navigate(`/payments/${p.id}`)}>
									<td>
										<Link to={`/payments/${p.id}`}>#{p.number}</Link>
									</td>
									<td>
										{payee(p)}
										{p.memo && <div className="small muted">{p.memo}</div>}
									</td>
									<td className="num">{money(p.chain, p.amount)}</td>
									<td>
										<StatusWord status={p.status} />
										{p.status === 'blocked' && <div className="small muted">by "{p.decision.ruleName}"</div>}
										{p.status === 'waiting' && p.releaseAt && <div className="small muted">until {when(p.releaseAt)}</div>}
										{p.status === 'cancelled' && p.cancelledBy && <div className="small muted">by {p.cancelledBy}</div>}
									</td>
									<td className="small muted">
										{when(p.createdAt)} by {p.requestedBy}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</section>
		</>
	);
}

const OUTCOME_TEXT: Record<RuleDecision['outcome'], string> = {
	allow: 'Will be sent right away',
	'needs-approval': 'Will wait for approval',
	block: 'Will be blocked',
};

function NewPayment({ onSent }: { onSent: () => Promise<void> }) {
	const { org, me } = useConsole();
	const prices = usePrices();
	const [draft, setDraft] = useState<PaymentDraft>({ chain: 'solana', to: '', amount: '', memo: '' });
	const [preview, setPreview] = useState<RuleDecision | null>(null);
	const send = useAction();
	const canPay = me && me.role !== 'auditor';
	const known = org.recipients.filter((r) => r.chain === draft.chain);

	useEffect(() => {
		setPreview(null);
		if (!draft.to.trim() || !/^\d+(\.\d+)?$/.test(draft.amount) || Number(draft.amount) <= 0) return;
		const t = setTimeout(() => {
			rules.checkPayment({ ...draft, to: draft.to.trim() }).then(setPreview, () => setPreview(null));
		}, 300);
		return () => clearTimeout(t);
	}, [draft.chain, draft.to, draft.amount]); // eslint-disable-line react-hooks/exhaustive-deps

	if (!canPay) return <p className="notice">Auditors can see payments but not request them.</p>;

	return (
		<form
			className="sheet"
			onSubmit={(e) => {
				e.preventDefault();
				void send.run(async () => {
					const p = await rules.submitPayment({ ...draft, to: draft.to.trim() });
					await onSent();
					navigate(`/payments/${p.id}`);
				});
			}}
		>
			<h2 style={{ marginBottom: '1rem' }}>New payment</h2>
			<div className="fields">
				<div>
					<label htmlFor="p-chain">Network</label>
					<select id="p-chain" value={draft.chain} onChange={(e) => setDraft({ ...draft, chain: e.target.value as Chain, to: '' })}>
						{CHAINS.map((c) => (
							<option key={c} value={c}>
								{chainName(c)} ({SYMBOL[c]})
							</option>
						))}
					</select>
				</div>
				<div>
					<label htmlFor="p-amount">Amount in {SYMBOL[draft.chain]}</label>
					<input
						id="p-amount"
						inputMode="decimal"
						value={draft.amount}
						onChange={(e) => setDraft({ ...draft, amount: e.target.value.replace(',', '.') })}
						placeholder="0.5"
					/>
					<div className="small muted" style={{ minHeight: '1.25rem' }}>
						{approxUsd(prices, draft.chain, draft.amount)}
					</div>
				</div>
			</div>
			<div className="field">
				<label htmlFor="p-to">Pay to</label>
				{known.length > 0 && (
					<select
						aria-label="Approved recipient"
						value={known.find((r) => r.address === draft.to)?.address ?? ''}
						onChange={(e) => setDraft({ ...draft, to: e.target.value })}
						style={{ marginBottom: '0.5rem' }}
					>
						<option value="">Choose an approved recipient, or type an address below</option>
						{known.map((r) => (
							<option key={r.address} value={r.address}>
								{r.name}
							</option>
						))}
					</select>
				)}
				<input id="p-to" className="mono" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} placeholder={`Their ${chainName(draft.chain)} address`} />
			</div>
			<div className="field">
				<label htmlFor="p-memo">Note (optional)</label>
				<input id="p-memo" maxLength={64} value={draft.memo} onChange={(e) => setDraft({ ...draft, memo: e.target.value })} placeholder="Invoice 1042" />
			</div>

			{preview && (
				<div className={`preview ${preview.outcome}`} style={{ marginTop: '1.25rem' }} aria-live="polite">
					<strong>{OUTCOME_TEXT[preview.outcome]}</strong>
					<div className="small">
						{preview.ruleIndex === null ? 'No rule applies to this payment.' : `Rule: "${preview.ruleName}"`}
						{preview.outcome === 'needs-approval' && ` (${preview.approvalsNeeded} approvals; yours counts as one)`}
					</div>
					{preview.spendingLimit && (
						<div className="small">
							{preview.spendingLimit.periodEndsAt === null
								? `The limit for a whole period is ${limitMoney(preview.spendingLimit.unit, draft.chain, preview.spendingLimit.left)}.`
								: `${Number(preview.spendingLimit.left) > 0 ? `Only ${limitMoney(preview.spendingLimit.unit, draft.chain, preview.spendingLimit.left)} is` : 'Nothing is'} left in this period, which ends at ${when(preview.spendingLimit.periodEndsAt)}.`}
						</div>
					)}
					{preview.noPrice && (
						<div className="small">
							This limit is in dollars, and there is no {SYMBOL[draft.chain]} price from the last 10 minutes to value the payment with.
						</div>
					)}
					{preview.timeLock && (
						<div className="small">
							Then it waits {duration(preview.timeLock.seconds)} before sending ("{preview.timeLock.ruleName}").
						</div>
					)}
				</div>
			)}

			<ErrorNote error={send.error} />
			<div className="row" style={{ marginTop: '1.25rem' }}>
				<button type="submit" disabled={send.busy || !draft.to.trim() || !draft.amount}>
					{send.busy ? 'Requesting…' : 'Request payment'}
				</button>
				{org.frozen && <span className="small muted">Payments are frozen: requests are recorded but nothing is sent.</span>}
			</div>
		</form>
	);
}

function PaymentDetail({ payment: p, reload }: { payment: Payment; reload: () => Promise<void> }) {
	const { org, me } = useConsole();
	const prices = usePrices();
	const act = useAction();
	const canCancel = me && me.role !== 'auditor' && (p.status === 'waiting' || (p.status === 'ready' && org.frozen));
	const canDecide =
		me &&
		me.role !== 'auditor' &&
		p.status === 'needs-approval' &&
		!p.approvedBy.includes(me.name) &&
		!p.rejectedBy.includes(me.name);

	return (
		<>
			<p style={{ marginBottom: '1.5rem' }}>
				<Link to="/payments">All payments</Link>
			</p>
			{p.status === 'blocked' ? (
				<BlockedSlip payment={p} />
			) : (
				<div className="stack">
					<PageHead title={`Payment #${p.number}`} />
					<div className="row">
						<StatusWord status={p.status} />
						{p.status === 'needs-approval' && (
							<span className="muted">
								Held by "{p.decision.ruleName}": {p.approvedBy.length} of {p.decision.approvalsNeeded} approvals
							</span>
						)}
						{(p.status === 'ready' || p.status === 'signing') && (
							<span className="muted">{org.frozen ? 'Waiting: payments are frozen.' : 'Being signed and sent. This takes about a minute.'}</span>
						)}
						{p.status === 'waiting' && p.releaseAt && (
							<span className="muted">
								<SendsAt at={p.releaseAt} />
								{p.decision.timeLock && `, under "${p.decision.timeLock.ruleName}"`}
								{org.frozen && '. Payments are frozen, so it waits longer.'}
							</span>
						)}
						{p.status === 'cancelled' && <span className="muted">Cancelled by {p.cancelledBy ?? 'a member'}. It will not be sent.</span>}
					</div>
					<div className="sheet receipt" style={{ maxWidth: '40rem' }}>
						<div className="amount">
							{p.amount} <small>{SYMBOL[p.chain]}</small>
						</div>
						<div className="small muted">{approxUsd(prices, p.chain, p.amount)}</div>
						<Details payment={p} />
					</div>
					{p.status === 'needs-approval' && (
						<p className="muted" style={{ maxWidth: '40rem' }}>
							Approvers approve from their phone with a passkey. You can also approve or reject here if you have not yet.
						</p>
					)}
					{p.status === 'needs-approval' && p.decision.timeLock && (
						<p className="muted" style={{ maxWidth: '40rem' }}>
							Once approved, it waits {duration(p.decision.timeLock.seconds)} before it is sent ("{p.decision.timeLock.ruleName}").
						</p>
					)}
					{canCancel && (
						<div className="notice row" style={{ maxWidth: '40rem', justifyContent: 'space-between' }}>
							<span>Something wrong with this payment? Cancel it before it is sent.</span>
							<button
								type="button"
								className="danger"
								disabled={act.busy}
								onClick={() => void act.run(async () => (await rules.cancelPayment(p.id, { kind: 'console' }), await reload()))}
							>
								{act.busy ? 'Cancelling…' : 'Cancel payment'}
							</button>
						</div>
					)}
					{canDecide && (
						<div className="row">
							<button
								type="button"
								disabled={act.busy}
								onClick={() => void act.run(async () => (await rules.approvePayment(p.id, { kind: 'console' }), await reload()))}
							>
								Approve
							</button>
							<button
								type="button"
								className="secondary"
								disabled={act.busy}
								onClick={() => void act.run(async () => (await rules.rejectPayment(p.id, { kind: 'console' }), await reload()))}
							>
								Reject
							</button>
						</div>
					)}
					<ErrorNote error={act.error ?? (p.status !== 'sent' ? p.error : null)} />
				</div>
			)}
		</>
	);
}

function Details({ payment: p }: { payment: Payment }) {
	return (
		<dl>
			<dt>To</dt>
			<dd>
				{p.toName && <div>{p.toName}</div>}
				<span className="mono">{p.to}</span>
			</dd>
			<dt>Network</dt>
			<dd>{chainName(p.chain)} (test network)</dd>
			{p.memo && (
				<>
					<dt>Note</dt>
					<dd>{p.memo}</dd>
				</>
			)}
			<dt>Requested</dt>
			<dd>
				{when(p.createdAt)} by {p.requestedBy}
			</dd>
			{p.approvedBy.length > 0 && (
				<>
					<dt>Approved by</dt>
					<dd>{p.approvedBy.join(', ')}</dd>
				</>
			)}
			{p.rejectedBy.length > 0 && (
				<>
					<dt>Rejected by</dt>
					<dd>{p.rejectedBy.join(', ')}</dd>
				</>
			)}
			{p.explorerUrl && (
				<>
					<dt>Receipt</dt>
					<dd>
						<a href={p.explorerUrl} target="_blank" rel="noreferrer">
							View the transfer on the network's public record
						</a>
					</dd>
				</>
			)}
		</dl>
	);
}

/** The blocked payment message: which rule stopped it, and what to do next. */
function BlockedSlip({ payment: p }: { payment: Payment }) {
	const { org } = useConsole();
	const frozen = p.decision.ruleName === 'Payments are frozen';
	const rule = org.rules[p.decision.ruleIndex ?? -1];
	const limit = p.decision.spendingLimit;
	// What the limit has left right now, which may be less than when it blocked.
	const today = limit ? org.spending.find((s) => s.ruleIndex === p.decision.ruleIndex && s.chain === p.chain && s.ruleName === p.decision.ruleName) : undefined;
	const leftNow = today && today.periodEndsAt !== null && today.periodEndsAt === limit?.periodEndsAt ? today.left : null;
	const next = frozen
		? 'An admin froze all payments. Once they unfreeze, request the payment again.'
		: p.decision.noPrice
			? `Request the payment again once there is a recent ${SYMBOL[p.chain]} price: the Rules page shows how old the latest one is. An admin can also change the limit to an amount in ${SYMBOL[p.chain]}, which needs no price.`
		: limit
			? limit.periodEndsAt === null
				? `This payment alone is more than the limit for a whole period (${limitMoney(limit.unit, p.chain, limit.left)}). Split it over several periods, or ask an admin whether the limit should change.`
				: limit.periodEndsAt > Date.now()
					? `${Number(leftNow ?? limit.left) > 0 ? `Request ${limit.unit === 'usd' ? `a payment worth ${dollars(leftNow ?? limit.left)}` : money(p.chain, leftNow ?? limit.left)} or less now, or request` : 'The limit for this period is used up. Request'} the payment again after the period ends at ${when(limit.periodEndsAt)}. An admin can also change the limit.`
					: 'The period this payment was counted against has ended. Request the payment again.'
		: rule?.template === 'approved-recipients-only'
			? 'Ask an admin to add this recipient to the approved list on the Rules page, then request the payment again.'
			: rule?.template === 'per-payment-limit'
				? 'Split it into smaller payments within the limit, or ask an admin whether the limit should change.'
				: 'Ask an admin about this rule on the Rules page.';
	return (
		<article className="blocked-slip" aria-labelledby="blocked-title">
			<p className="verdict" id="blocked-title">
				Payment #{p.number} was blocked. Nothing was sent.
			</p>
			<blockquote>{p.decision.ruleName}</blockquote>
			<p className="muted">
				{frozen
					? 'Payments are frozen for the whole treasury.'
					: `This rule${p.decision.ruleIndex !== null ? ` (number ${p.decision.ruleIndex + 1} on the Rules page)` : ''} stopped the payment the moment it was requested.`}
				{limit &&
					limit.periodEndsAt !== null &&
					` It would have taken the total paid out in the period over the limit: ${limitMoney(limit.unit, p.chain, limit.left)} was left at that moment.`}
				{p.decision.noPrice &&
					` The rule's limit is in dollars. There was no ${SYMBOL[p.chain]} price from the last 10 minutes, so the payment could not be valued.`}
			</p>
			<Details payment={p} />
			<div className="next">
				<strong>What to do next</strong>
				<p>{next}</p>
			</div>
		</article>
	);
}
