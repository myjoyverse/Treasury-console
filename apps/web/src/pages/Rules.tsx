/**
 * Rule setup. Each rule reads as one sentence with blanks to fill in, in the
 * order the rules are checked. The rule's name is what people see when the
 * rule stops a payment.
 */
import {
	type ApprovedRecipient,
	type Chain,
	CHAINS,
	type CoinPrice,
	type Member,
	type RuleTemplate,
	SPENDING_PERIOD_MAX_SECONDS,
	SPENDING_PERIOD_MIN_SECONDS,
	type SpendingPeriod,
	type SpendingStatus,
	SYMBOL,
	TIME_LOCK_MAX_SECONDS,
	TIME_LOCK_MIN_SECONDS,
} from '@treasury/core';
import { Fragment, useEffect, useState } from 'react';

import { useConsole } from '../App.tsx';
import { approxUsd, usePrices } from '../prices.ts';
import { rules } from '../rules.ts';
import { chainName, dollars, duration, ErrorNote, PageHead, shortAddress, SpendingUsed, useAction, usePoll } from '../ui.tsx';

const MAX_RULES = 8;
const MAX_RECIPIENTS = 16;

const NEW_RULE: Record<RuleTemplate['template'], () => RuleTemplate> = {
	'approved-recipients-only': () => ({ template: 'approved-recipients-only', name: 'Only pay approved recipients', chains: [...CHAINS] }),
	'per-payment-limit': () => ({
		template: 'per-payment-limit',
		name: 'Single payment limit',
		limits: { solana: '10', ethereum: '1', bitcoin: '0.05' },
	}),
	'approval-over-threshold': () => ({
		template: 'approval-over-threshold',
		name: 'Second approval for large payments',
		thresholds: { solana: '1', ethereum: '0.1', bitcoin: '0.005' },
		approvals: 2,
	}),
	'time-lock': () => ({
		template: 'time-lock',
		name: 'Wait a day on large payments',
		thresholds: { solana: '5', ethereum: '0.5', bitcoin: '0.02' },
		delaySeconds: 24 * 60 * 60,
	}),
	'spending-limit': () => ({
		template: 'spending-limit',
		name: 'Daily spending limit',
		limits: { solana: '20', ethereum: '2', bitcoin: '0.1' },
		period: { kind: 'calendar', unit: 'day' },
	}),
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function Rules() {
	const { org, me, reload } = useConsole();
	const isAdmin = me?.role === 'admin';
	const [draft, setDraft] = useState<RuleTemplate[]>(org.rules);
	const [baseline, setBaseline] = useState<RuleTemplate[]>(org.rules);
	const save = useAction();
	const prices = usePrices();
	const payers = org.members.filter((m) => m.role !== 'auditor');
	const approvers = payers.length;

	// Follow changes saved elsewhere, unless there are unsaved edits here.
	useEffect(() => {
		if (!same(org.rules, baseline)) {
			if (same(draft, baseline)) setDraft(org.rules);
			setBaseline(org.rules);
		}
	}, [org.rules]); // eslint-disable-line react-hooks/exhaustive-deps

	const dirty = !same(draft, org.rules);
	const problems = draft.flatMap((r, i) => ruleProblems(r, payers).map((p) => `Rule ${i + 1}: ${p}`));

	const update = (i: number, r: RuleTemplate) => setDraft(draft.map((x, j) => (j === i ? r : x)));
	const move = (i: number, d: -1 | 1) => {
		const next = [...draft];
		[next[i], next[i + d]] = [next[i + d], next[i]];
		setDraft(next);
	};

	return (
		<>
			<PageHead title="Rules">
				Every payment request is checked against these rules, from the top. The first rule that applies decides what
				happens. People see a rule's name when it stops their payment.
			</PageHead>

			<section className="section">
				<fieldset disabled={!isAdmin} style={{ border: 0, padding: 0, margin: 0 }}>
					<ol className="rulebook" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
						{draft.map((r, i) => (
							<li className="rule" key={i}>
								<div className="order" aria-hidden>
									{i + 1}
								</div>
								<div>
									<div className="name">
										<input
											aria-label={`Name of rule ${i + 1}`}
											maxLength={32}
											value={r.name}
											onChange={(e) => update(i, { ...r, name: e.target.value })}
										/>
									</div>
									<RuleSentence rule={r} onChange={(x) => update(i, x)} payers={payers} prices={prices} />
									{/* What a saved spending limit has counted so far. */}
									{!dirty && r.template === 'spending-limit' && <SpendingSoFar status={org.spending.filter((s) => s.ruleIndex === i)} />}
								</div>
								{isAdmin && (
									<div className="tools">
										<button type="button" className="quiet" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Move rule ${i + 1} up`}>
											Up
										</button>
										<button
											type="button"
											className="quiet"
											disabled={i === draft.length - 1}
											onClick={() => move(i, 1)}
											aria-label={`Move rule ${i + 1} down`}
										>
											Down
										</button>
										<button type="button" className="quiet" onClick={() => setDraft(draft.filter((_, j) => j !== i))}>
											Remove
										</button>
									</div>
								)}
							</li>
						))}
					</ol>
					<p className="otherwise">
						{draft.length === 0 ? 'With no rules, every payment is sent.' : 'If no rule applies, the payment is sent.'}
						{draft.some((r) => r.template === 'time-lock') &&
							' Waiting periods apply on top of the other rules, wherever they are in the list; if two apply, the longer wait counts.'}
						{draft.some((r) => r.template === 'spending-limit') &&
							' Spending limits also apply on top of the other rules, wherever they are in the list: they count every payment that is not blocked.'}
					</p>

					{isAdmin && draft.length < MAX_RULES && (
						<div className="rulebook-foot">
							<span className="muted">Add a rule:</span>
							<button type="button" className="secondary" onClick={() => setDraft([...draft, NEW_RULE['approved-recipients-only']()])}>
								Approved recipients only
							</button>
							<button type="button" className="secondary" onClick={() => setDraft([...draft, NEW_RULE['per-payment-limit']()])}>
								Limit per payment
							</button>
							<button type="button" className="secondary" onClick={() => setDraft([...draft, NEW_RULE['approval-over-threshold']()])}>
								Second approval above an amount
							</button>
							<button type="button" className="secondary" onClick={() => setDraft([...draft, NEW_RULE['time-lock']()])}>
								Wait before sending large payments
							</button>
							<button type="button" className="secondary" onClick={() => setDraft([...draft, NEW_RULE['spending-limit']()])}>
								Spending limit per period
							</button>
						</div>
					)}
				</fieldset>

				{isAdmin ? (
					<div className="stack" style={{ marginTop: '1.5rem' }}>
						{problems.length > 0 && dirty && (
							<ul className="error" style={{ margin: 0, paddingLeft: '2rem' }}>
								{problems.map((p) => (
									<li key={p}>{p}</li>
								))}
							</ul>
						)}
						<ErrorNote error={save.error} />
						<div className="row">
							<button
								type="button"
								disabled={!dirty || problems.length > 0 || save.busy}
								onClick={() =>
									void save.run(async () => {
										await rules.setRules(draft.map((r) => ({ ...r, name: r.name.trim() })));
										await reload();
									})
								}
							>
								{save.busy ? 'Saving rules…' : 'Save rules'}
							</button>
							{dirty && !save.busy && (
								<button type="button" className="quiet" onClick={() => setDraft(org.rules)}>
									Discard changes
								</button>
							)}
							{!dirty && <span className="small muted">All changes saved. Each change is recorded in History.</span>}
						</div>
					</div>
				) : (
					<p className="notice" style={{ marginTop: '1.5rem' }}>
						Only admins can change rules.
					</p>
				)}
			</section>

			<Recipients />
		</>
	);
}

function ruleProblems(r: RuleTemplate, payers: Member[]): string[] {
	const out: string[] = [];
	const approvers = payers.length;
	if ((r.template === 'per-payment-limit' || r.template === 'spending-limit') && r.member !== undefined && !payers.some((m) => m.index === r.member)) {
		out.push('pick a person who can request payments, or anyone');
	}
	if (!r.name.trim()) out.push('give it a name');
	const amounts =
		r.template === 'per-payment-limit' || r.template === 'spending-limit'
			? r.limits
			: r.template === 'approved-recipients-only'
				? null
				: r.thresholds;
	if (amounts) {
		const set = Object.values(amounts).filter((v): v is string => v !== undefined && v !== '');
		if (set.length === 0) out.push('fill in at least one amount');
		const inDollars = (r.template === 'per-payment-limit' || r.template === 'spending-limit') && r.unit === 'usd';
		if (set.some((v) => !/^\d+(\.\d+)?$/.test(v) || Number(v) < 0)) out.push('amounts must be plain numbers, like 0.5');
		else if (inDollars && set.some((v) => (v.split('.')[1] ?? '').length > 2)) out.push('dollar amounts have at most two decimal places');
		else if (r.template === 'spending-limit' && set.some((v) => Number(v) === 0)) {
			out.push('a spending limit must be above zero; leave a network empty for no limit there');
		}
	}
	if (
		r.template === 'spending-limit' &&
		r.period.kind === 'fixed' &&
		!(r.period.seconds >= SPENDING_PERIOD_MIN_SECONDS && r.period.seconds <= SPENDING_PERIOD_MAX_SECONDS)
	) {
		out.push('the period must be between 1 minute and 30 days');
	}
	if (r.template === 'approved-recipients-only' && r.chains.length === 0) out.push('pick at least one network');
	if (r.template === 'time-lock' && !(r.delaySeconds >= TIME_LOCK_MIN_SECONDS && r.delaySeconds <= TIME_LOCK_MAX_SECONDS)) {
		out.push('the wait must be between 1 minute and 7 days');
	}
	if (r.template === 'approval-over-threshold' && (r.approvals < 1 || r.approvals > approvers)) {
		out.push(`the number of approvals must be between 1 and ${approvers}, the number of people who can approve`);
	}
	return out;
}

type Prices = ReturnType<typeof usePrices>;

function RuleSentence({
	rule,
	onChange,
	payers,
	prices,
}: {
	rule: RuleTemplate;
	onChange: (r: RuleTemplate) => void;
	/** The members who can request and approve payments. */
	payers: Member[];
	prices: Prices;
}) {
	const approvers = payers.length;
	if (rule.template === 'approved-recipients-only') {
		const toggle = (c: Chain) =>
			onChange({ ...rule, chains: rule.chains.includes(c) ? rule.chains.filter((x) => x !== c) : CHAINS.filter((x) => x === c || rule.chains.includes(x)) });
		return (
			<p className="sentence">
				<span className="verdict block">Block</span> any payment on{' '}
				{CHAINS.map((c, i) => (
					<Fragment key={c}>
						<label style={{ display: 'inline', fontSize: 'inherit', fontWeight: 600 }}>
							<input type="checkbox" checked={rule.chains.includes(c)} onChange={() => toggle(c)} style={{ width: 'auto', marginRight: '0.25rem' }} />
							{chainName(c)}
						</label>
						{i < CHAINS.length - 2 ? ', ' : i === CHAINS.length - 2 ? ' or ' : ''}
					</Fragment>
				))}{' '}
				to an address that is not on the approved list below.
			</p>
		);
	}
	if (rule.template === 'per-payment-limit') {
		return (
			<>
				<p className="sentence">
					<span className="verdict block">Block</span> any single payment asked for by{' '}
				<Who member={rule.member} payers={payers} onChange={(member) => onChange(withMember(rule, member))} /> over{' '}
					<Amounts values={rule.limits} onChange={(limits) => onChange({ ...rule, limits })} prices={prices} unit={rule.unit} />, counted in{' '}
					<Unit unit={rule.unit} onChange={(unit) => onChange(withUnit(rule, unit))} />.
				</p>
				{rule.unit === 'usd' && <DollarNote chains={CHAINS.filter((c) => rule.limits[c] !== undefined)} />}
			</>
		);
	}
	if (rule.template === 'time-lock') {
		return (
			<>
				<p className="sentence">
					<span className="verdict held">Wait</span> <Delay seconds={rule.delaySeconds} onChange={(delaySeconds) => onChange({ ...rule, delaySeconds })} />{' '}
					before sending any payment over{' '}
					<Amounts values={rule.thresholds} onChange={(thresholds) => onChange({ ...rule, thresholds })} prices={prices} />.
				</p>
				<p className="small muted" style={{ marginTop: '0.25rem' }}>
					The wait starts once the payment is fully approved. During the wait, any admin or approver can cancel it.
				</p>
			</>
		);
	}
	if (rule.template === 'spending-limit') {
		const current = periodKey(rule.period);
		const periods = PERIODS.some((p) => periodKey(p.period) === current)
			? PERIODS
			: [...PERIODS, { period: rule.period, label: rule.period.kind === 'fixed' ? duration(rule.period.seconds) : rule.period.unit }];
		return (
			<>
				<p className="sentence">
					<span className="verdict block">Block</span> any payment that would take the total asked for by{' '}
					<Who member={rule.member} payers={payers} onChange={(member) => onChange(withMember(rule, member))} /> in{' '}
					<select
						aria-label="Length of the period"
						value={current}
						onChange={(e) => onChange({ ...rule, period: periods.find((p) => periodKey(p.period) === e.target.value)!.period })}
					>
						{periods.map((p) => (
							<option key={periodKey(p.period)} value={periodKey(p.period)}>
								{p.label}
							</option>
						))}
					</select>{' '}
					over <Amounts values={rule.limits} onChange={(limits) => onChange({ ...rule, limits })} prices={prices} unit={rule.unit} />, counted in{' '}
					<Unit unit={rule.unit} onChange={(unit) => onChange(withUnit(rule, unit))} />.
				</p>
				<p className="small muted" style={{ marginTop: '0.25rem' }}>
					Each network has its own total.{' '}
					{rule.member !== undefined && 'Only payments this person asks for count, whoever approves them. '}
					{rule.period.kind === 'calendar'
						? `A calendar ${rule.period.unit} is counted in UTC${rule.period.unit === 'week' ? ', from Monday' : ''}, which can differ from your local time.`
						: 'This period starts with the first payment counted in it.'}{' '}
					Payments still waiting for approval count; a rejected or cancelled payment gives its amount back.
				</p>
				{rule.unit === 'usd' && <DollarNote chains={CHAINS.filter((c) => rule.limits[c] !== undefined)} />}
			</>
		);
	}
	return (
		<p className="sentence">
			<span className="verdict held">Hold</span> any payment over{' '}
			<Amounts values={rule.thresholds} onChange={(thresholds) => onChange({ ...rule, thresholds })} prices={prices} /> until{' '}
			<select
				aria-label="Approvals needed"
				value={rule.approvals}
				onChange={(e) => onChange({ ...rule, approvals: Number(e.target.value) })}
			>
				{Array.from({ length: Math.max(approvers, rule.approvals) }, (_, i) => i + 1).map((n) => (
					<option key={n} value={n}>
						{n === 1 ? 'one person has' : `${['', '', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'][n] ?? n} people have`}
					</option>
				))}
			</select>{' '}
			approved it. The person who asks for the payment counts as one approval.
		</p>
	);
}

type Limit = Extract<RuleTemplate, { template: 'per-payment-limit' | 'spending-limit' }>;

/** The same limit for one member, or for everyone when `member` is undefined. */
function withMember<T extends Limit>(rule: T, member: number | undefined): T {
	const { member: _, ...rest } = rule;
	return (member === undefined ? rest : { ...rest, member }) as T;
}

/**
 * The same limit in another unit. The amounts are cleared: 10 SOL must
 * never turn into 10 dollars by itself.
 */
function withUnit<T extends Limit>(rule: T, unit: 'usd' | undefined): T {
	const { unit: _, ...rest } = rule;
	return { ...rest, limits: {}, ...(unit ? { unit } : {}) } as T;
}

/** What a limit's amounts are in: each coin's own unit, or US dollars. */
function Unit({ unit, onChange }: { unit: 'usd' | undefined; onChange: (unit: 'usd' | undefined) => void }) {
	return (
		<select aria-label="What the amounts are in" value={unit ?? ''} onChange={(e) => onChange(e.target.value === 'usd' ? 'usd' : undefined)}>
			<option value="">each coin's own unit</option>
			<option value="usd">US dollars</option>
		</select>
	);
}

/** How a limit in dollars values payments, and the prices it would use right now. */
function DollarNote({ chains }: { chains: Chain[] }) {
	const { data } = usePoll<CoinPrice[]>(() => rules.getCoinPrices(), 30_000);
	const age = (p: CoinPrice) => {
		const minutes = Math.round((Date.now() - p.publishedAt) / 60_000);
		return minutes < 1 ? 'under a minute old' : minutes < 120 ? `${minutes} minute${minutes === 1 ? '' : 's'} old` : `${Math.round(minutes / 60)} hours old`;
	};
	return (
		<>
			<p className="small muted" style={{ marginTop: '0.25rem' }}>
				Each payment is valued in dollars at the moment it is requested, with the coin's price from the Pyth price network. Later price
				changes do not change what was counted. The limit is only as correct as that price. When there is no price from the last 10
				minutes, the payment is blocked.
			</p>
			{data && chains.length > 0 && (
				<ul className="small muted" style={{ margin: '0.5rem 0 0', paddingLeft: '1.25rem' }}>
					{chains.map((c) => {
						const p = data.find((x) => x.chain === c);
						return (
							<li key={c}>
								{!p
									? `${SYMBOL[c]}: no price found. Payments on ${chainName(c)} under this rule are blocked.`
									: p.fresh
										? `${SYMBOL[c]} price now: ${dollars(p.usd.toFixed(2))} (${age(p)}).`
										: p.refreshable
											? `${SYMBOL[c]}: the latest price here is ${age(p)}. The console fetches a newer one when a payment is requested.`
											: `${SYMBOL[c]}: the latest price is ${age(p)}. Payments on ${chainName(c)} under this rule are blocked until there is a newer one.`}
							</li>
						);
					})}
				</ul>
			)}
		</>
	);
}

/** Whose requests a limit applies to: anyone, or one person. */
function Who({ member, payers, onChange }: { member: number | undefined; payers: Member[]; onChange: (member: number | undefined) => void }) {
	return (
		<select
			aria-label="Whose requests the limit applies to"
			value={member ?? ''}
			onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
		>
			<option value="">anyone</option>
			{member !== undefined && !payers.some((m) => m.index === member) && <option value={member}>someone who cannot request payments</option>}
			{payers.map((m) => (
				<option key={m.index} value={m.index}>
					{m.name}
				</option>
			))}
		</select>
	);
}

/** The periods a spending limit offers. The short one is for trying the rule out. */
const PERIODS: { period: SpendingPeriod; label: string }[] = [
	{ period: { kind: 'calendar', unit: 'day' }, label: 'a calendar day' },
	{ period: { kind: 'calendar', unit: 'week' }, label: 'a calendar week' },
	{ period: { kind: 'calendar', unit: 'month' }, label: 'a calendar month' },
	{ period: { kind: 'fixed', seconds: 24 * 60 * 60 }, label: '1 day from the first payment' },
	{ period: { kind: 'fixed', seconds: 7 * 24 * 60 * 60 }, label: '7 days from the first payment' },
	{ period: { kind: 'fixed', seconds: 30 * 24 * 60 * 60 }, label: '30 days from the first payment' },
	{ period: { kind: 'fixed', seconds: 5 * 60 }, label: '5 minutes (to try it out)' },
];

const periodKey = (p: SpendingPeriod) => (p.kind === 'calendar' ? p.unit : String(p.seconds));

function SpendingSoFar({ status }: { status: SpendingStatus[] }) {
	if (status.length === 0) return null;
	return (
		<ul className="small muted" style={{ margin: '0.5rem 0 0', paddingLeft: '1.25rem' }}>
			{status.map((s) => (
				<li key={s.chain}>
					<SpendingUsed status={s} />
				</li>
			))}
		</ul>
	);
}

const UNITS = [
	{ seconds: 60, one: 'minute', many: 'minutes' },
	{ seconds: 3600, one: 'hour', many: 'hours' },
	{ seconds: 86400, one: 'day', many: 'days' },
] as const;

/** A wait as a number and a unit: "24 hours". */
function Delay({ seconds, onChange }: { seconds: number; onChange: (s: number) => void }) {
	const initial = [...UNITS].reverse().find((u) => seconds % u.seconds === 0) ?? UNITS[0];
	const [unit, setUnit] = useState<number>(initial.seconds);
	const [text, setText] = useState(String(seconds / initial.seconds));
	const apply = (t: string, u: number) => {
		setText(t);
		setUnit(u);
		const n = Number(t);
		onChange(Number.isFinite(n) && n > 0 ? Math.round(n * u) : 0);
	};
	return (
		<>
			<input className="amount" style={{ width: '4.5rem' }} inputMode="numeric" aria-label="How long to wait" value={text} onChange={(e) => apply(e.target.value, unit)} />{' '}
			<select aria-label="Unit" value={unit} onChange={(e) => apply(text, Number(e.target.value))}>
				{UNITS.map((u) => (
					<option key={u.seconds} value={u.seconds}>
						{Number(text) === 1 ? u.one : u.many}
					</option>
				))}
			</select>
		</>
	);
}

function Amounts({
	values,
	onChange,
	prices,
	unit,
}: {
	values: Partial<Record<Chain, string>>;
	onChange: (v: Partial<Record<Chain, string>>) => void;
	prices: Prices;
	/** 'usd' when the amounts are dollars: "$ 250 on Solana". */
	unit?: 'usd';
}) {
	return (
		<>
			{CHAINS.map((c, i) => (
				<Fragment key={c}>
					{unit === 'usd' && '$ '}
					<input
						className="amount"
						inputMode="decimal"
						aria-label={unit === 'usd' ? `Dollars on ${chainName(c)}` : `Amount in ${SYMBOL[c]}`}
						placeholder="no limit"
						title={unit === 'usd' ? undefined : (approxUsd(prices, c, values[c] ?? null) ?? undefined)}
						value={values[c] ?? ''}
						onChange={(e) => {
							const v = e.target.value.replace(',', '.');
							const next = { ...values };
							if (v === '') delete next[c];
							else next[c] = v;
							onChange(next);
						}}
					/>{' '}
					{unit === 'usd' ? `on ${chainName(c)}` : SYMBOL[c]}
					{i < CHAINS.length - 2 ? ', ' : i === CHAINS.length - 2 ? ' or ' : ''}
				</Fragment>
			))}
		</>
	);
}

function Recipients() {
	const { org, me, reload } = useConsole();
	const isAdmin = me?.role === 'admin';
	const [draft, setDraft] = useState<ApprovedRecipient>({ chain: 'solana', address: '', name: '' });
	const save = useAction();

	const apply = (list: ApprovedRecipient[]) =>
		save.run(async () => {
			await rules.setApprovedRecipients(list);
			await reload();
		});

	return (
		<section className="section">
			<h2>Approved recipients</h2>
			<p className="muted" style={{ marginBottom: '1rem' }}>
				The people and companies the treasury pays. A rule above can block payments to anyone not on this list.
			</p>
			{org.recipients.length === 0 ? (
				<p className="muted">No approved recipients yet.</p>
			) : (
				<table>
					<thead>
						<tr>
							<th>Name</th>
							<th>Network</th>
							<th>Address</th>
							{isAdmin && <th />}
						</tr>
					</thead>
					<tbody>
						{org.recipients.map((r, i) => (
							<tr key={`${r.chain}:${r.address}`}>
								<td>{r.name}</td>
								<td>{chainName(r.chain)}</td>
								<td className="mono" title={r.address}>
									{shortAddress(r.address)}
								</td>
								{isAdmin && (
									<td className="num">
										<button type="button" className="quiet" disabled={save.busy} onClick={() => void apply(org.recipients.filter((_, j) => j !== i))}>
											Remove
										</button>
									</td>
								)}
							</tr>
						))}
					</tbody>
				</table>
			)}

			{isAdmin && org.recipients.length < MAX_RECIPIENTS && (
				<form
					className="sheet"
					style={{ marginTop: '1rem' }}
					onSubmit={(e) => {
						e.preventDefault();
						void apply([...org.recipients, { ...draft, name: draft.name.trim(), address: draft.address.trim() }]).then(
							(ok) => ok && setDraft({ chain: draft.chain, address: '', name: '' }),
						);
					}}
				>
					<div className="fields">
						<div>
							<label htmlFor="rc-name">Name</label>
							<input id="rc-name" maxLength={32} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="Acme Supplies" />
						</div>
						<div>
							<label htmlFor="rc-chain">Network</label>
							<select id="rc-chain" value={draft.chain} onChange={(e) => setDraft({ ...draft, chain: e.target.value as Chain })}>
								{CHAINS.map((c) => (
									<option key={c} value={c}>
										{chainName(c)}
									</option>
								))}
							</select>
						</div>
					</div>
					<div className="field" style={{ marginTop: '1rem' }}>
						<label htmlFor="rc-address">Their address on {chainName(draft.chain)}</label>
						<input id="rc-address" className="mono" value={draft.address} onChange={(e) => setDraft({ ...draft, address: e.target.value })} />
					</div>
					<ErrorNote error={save.error} />
					<div className="row" style={{ marginTop: '1rem' }}>
						<button type="submit" className="secondary" disabled={!draft.name.trim() || !draft.address.trim() || save.busy}>
							{save.busy ? 'Saving…' : 'Add recipient'}
						</button>
					</div>
				</form>
			)}
		</section>
	);
}
