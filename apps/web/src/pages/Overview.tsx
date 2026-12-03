import { SYMBOL } from '@treasury/core';
import { useState } from 'react';

import { useConsole } from '../App.tsx';
import { approxUsd, usePrices } from '../prices.ts';
import { importConsoleKey, rules } from '../rules.ts';
import { chainName, ErrorNote, Link, money, navigate, PageHead, payee, SendsAt, SpendingUsed, StatusWord, useAction, usePoll } from '../ui.tsx';

const FAUCETS = {
	solana: 'https://faucet.solana.com',
	ethereum: 'https://cloud.google.com/application/web3/faucet/ethereum/sepolia',
	bitcoin: 'https://mempool.space/testnet4/faucet',
};

export function Overview() {
	const { org, me, reload } = useConsole();
	const balances = usePoll(() => rules.getBalances(), 20_000);
	const payments = usePoll(() => rules.listPayments(), 6000);
	const prices = usePrices();
	const freeze = useAction();
	const waiting = (payments.data ?? []).filter((p) => p.status === 'needs-approval');
	const timed = (payments.data ?? []).filter((p) => p.status === 'waiting');
	const canFreeze = me?.role === 'admin' || (me?.role === 'approver' && !org.frozen);
	const [copied, setCopied] = useState<string | null>(null);

	return (
		<>
			<PageHead title="Overview">The treasury's balances on each network, and anything waiting for a decision.</PageHead>

			{!me && <RestoreKey onDone={reload} />}

			<section className="section">
				<div className={`freeze ${org.frozen ? 'frozen' : ''}`}>
					<div>
						<h3>{org.frozen ? 'Payments are frozen' : 'Payments are running'}</h3>
						<p className="small muted" style={{ marginTop: '0.25rem' }}>
							{org.frozen
								? 'Nothing leaves the treasury until an admin unfreezes it. Requests are still recorded.'
								: 'Freeze stops every outgoing payment at once, including approved ones. Admins and approvers can freeze; only admins can unfreeze.'}
						</p>
					</div>
					{canFreeze && (
						<button
							type="button"
							className={org.frozen ? 'secondary' : 'danger'}
							disabled={freeze.busy}
							onClick={() =>
								void freeze.run(async () => {
									await (org.frozen ? rules.unfreeze() : rules.freeze());
									await reload();
								})
							}
						>
							{freeze.busy ? 'Saving…' : org.frozen ? 'Unfreeze payments' : 'Freeze all payments'}
						</button>
					)}
				</div>
				<ErrorNote error={freeze.error} />
			</section>

			<section className="section">
				<div className="spread" style={{ marginBottom: '1rem' }}>
					<h2>Balances</h2>
					<span className="small muted">Dollar values use today's price of the real coin, for scale only.</span>
				</div>
				<div className="balances">
					{(balances.data ?? []).map((b) => (
						<div className="balance" key={b.chain}>
							<div className="muted small">{chainName(b.chain)}</div>
							<div className="amount">
								{b.amount ?? '—'}
								<small>{SYMBOL[b.chain]}</small>
							</div>
							<div className="small muted">{b.error ? "Couldn't read the balance just now" : approxUsd(prices, b.chain, b.amount) ?? ' '}</div>
							<button
								type="button"
								className="quiet small"
								style={{ paddingLeft: 0, marginTop: '0.5rem' }}
								onClick={() => {
									void navigator.clipboard.writeText(b.address);
									setCopied(b.chain);
								}}
							>
								{copied === b.chain ? 'Address copied' : 'Copy deposit address'}
							</button>
							{b.amount === '0' && (
								<p className="small muted">
									Empty. Get free test coins from a{' '}
									<a href={FAUCETS[b.chain]} target="_blank" rel="noreferrer">
										faucet
									</a>
									.
								</p>
							)}
						</div>
					))}
					{!balances.data && <div className="balance muted">Reading balances…</div>}
				</div>
			</section>

			<section className="section">
				<div className="spread" style={{ marginBottom: '1rem' }}>
					<h2>Waiting for approval</h2>
					<Link to="/payments">All payments</Link>
				</div>
				{waiting.length === 0 ? (
					<p className="muted">Nothing is waiting. Payments that need a second approver appear here.</p>
				) : (
					<table>
						<tbody>
							{waiting.map((p) => (
								<tr key={p.id}>
									<td>#{p.number}</td>
									<td>{payee(p)}</td>
									<td className="num">{money(p.chain, p.amount)}</td>
									<td>
										<StatusWord status={p.status} />
									</td>
									<td className="small muted">
										{p.approvedBy.length} of {p.decision.approvalsNeeded} approvals
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</section>

			{org.spending.length > 0 && (
				<section className="section">
					<div className="spread" style={{ marginBottom: '1rem' }}>
						<h2>Spending limits</h2>
						<Link to="/rules">Rules</Link>
					</div>
					<table>
						<tbody>
							{org.spending.map((s) => (
								<tr key={`${s.ruleIndex}:${s.chain}`}>
									<td>
										{s.ruleName}
										{s.member !== null && (
											<div className="small muted">Only payments {org.members[s.member]?.name ?? 'one person'} asks for</div>
										)}
									</td>
									<td>{chainName(s.chain)}</td>
									<td className="small muted">
										<SpendingUsed status={s} />
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</section>
			)}

			{timed.length > 0 && (
				<section className="section">
					<h2 style={{ marginBottom: '0.5rem' }}>Approved, waiting to send</h2>
					<p className="muted" style={{ marginBottom: '1rem' }}>
						These payments are in their waiting period. Open one to cancel it.
					</p>
					<table>
						<tbody>
							{timed.map((p) => (
								<tr key={p.id} className="clickable" onClick={() => navigate(`/payments/${p.id}`)}>
									<td>#{p.number}</td>
									<td>{payee(p)}</td>
									<td className="num">{money(p.chain, p.amount)}</td>
									<td className="small muted">{p.releaseAt && <SendsAt at={p.releaseAt} />}</td>
								</tr>
							))}
						</tbody>
					</table>
				</section>
			)}
		</>
	);
}

function RestoreKey({ onDone }: { onDone: () => Promise<void> }) {
	const [open, setOpen] = useState(false);
	const [text, setText] = useState('');
	const { error, run } = useAction();
	return (
		<div className="notice stack" style={{ '--gap': '0.75rem', marginBottom: '1rem' } as React.CSSProperties}>
			<p>
				You are viewing this treasury without being a member, so you can look but not act. If you are the admin and
				moved browsers, use the console key you downloaded.
			</p>
			{open ? (
				<form
					className="stack"
					style={{ '--gap': '0.5rem' } as React.CSSProperties}
					onSubmit={(e) => {
						e.preventDefault();
						void run(async () => {
							importConsoleKey(text.trim());
							await onDone();
						});
					}}
				>
					<textarea aria-label="Console key" rows={3} value={text} onChange={(e) => setText(e.target.value)} />
					<ErrorNote error={error} />
					<div>
						<button type="submit" className="secondary">
							Use this key
						</button>
					</div>
				</form>
			) : (
				<div>
					<button type="button" className="secondary" onClick={() => setOpen(true)}>
						Use a saved console key
					</button>
				</div>
			)}
		</div>
	);
}
