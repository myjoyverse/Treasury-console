import { CHAIN_LABEL, type Chain, type LimitUnit, type Payment, type PaymentStatus, type SpendingStatus, SYMBOL } from '@treasury/core';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';

/** Load something now and every `everyMs`; `reload` refreshes at once. */
export function usePoll<T>(load: () => Promise<T>, everyMs = 6000) {
	const [data, setData] = useState<T | null>(null);
	const [error, setError] = useState<string | null>(null);
	const loadRef = useRef(load);
	loadRef.current = load;
	const reload = useCallback(async () => {
		try {
			setData(await loadRef.current());
			setError(null);
		} catch (e) {
			setError((e as Error).message);
		}
	}, []);
	useEffect(() => {
		void reload();
		const t = setInterval(() => void reload(), everyMs);
		return () => clearInterval(t);
	}, [reload, everyMs]);
	return { data, error, reload };
}

/** Run an action, keeping track of busy and error state. */
export function useAction() {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const run = useCallback(async (fn: () => Promise<unknown>) => {
		setBusy(true);
		setError(null);
		try {
			await fn();
			return true;
		} catch (e) {
			setError((e as Error).message);
			return false;
		} finally {
			setBusy(false);
		}
	}, []);
	return { busy, error, run, setError };
}

export function ErrorNote({ error }: { error: string | null }) {
	return error ? (
		<p className="error" role="alert">
			{error}
		</p>
	) : null;
}

export function PageHead({ title, children }: { title: string; children?: ReactNode }) {
	return (
		<header className="page-head">
			<h1>{title}</h1>
			{children && <p>{children}</p>}
		</header>
	);
}

const STATUS: Record<PaymentStatus, [string, string]> = {
	'needs-approval': ['Waiting for approval', 'held'],
	ready: ['Approved, sending', 'allowed'],
	waiting: ['Waiting to send', 'held'],
	signing: ['Sending', 'allowed'],
	sent: ['Sent', 'allowed'],
	blocked: ['Blocked', 'blocked'],
	rejected: ['Rejected', 'blocked'],
	failed: ['Could not send', 'blocked'],
	cancelled: ['Cancelled', 'blocked'],
};

export function StatusWord({ status }: { status: PaymentStatus }) {
	const [text, tone] = STATUS[status];
	return <span className={`status ${tone}`}>{text}</span>;
}

export function money(chain: Chain, amount: string | null) {
	return amount === null ? '—' : `${amount} ${SYMBOL[chain]}`;
}

/** "$1,250" or "$99.50": a dollar amount, to the cent. */
export function dollars(amount: string) {
	const n = Number(amount);
	return `$${n.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
}

/** An amount of a limit, in the limit's unit: "0.5 SOL" or "$250". */
export function limitMoney(unit: LimitUnit, chain: Chain, amount: string) {
	return unit === 'usd' ? dollars(amount) : money(chain, amount);
}

export function chainName(chain: Chain) {
	return CHAIN_LABEL[chain];
}

export function shortAddress(address: string) {
	return address.length > 16 ? `${address.slice(0, 6)}…${address.slice(-5)}` : address;
}

export function payee(p: Payment) {
	return p.toName ?? shortAddress(p.to);
}

export function when(ms: number) {
	const d = new Date(ms);
	const today = new Date().toDateString() === d.toDateString();
	return today
		? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
		: d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function navigate(path: string) {
	history.pushState(null, '', path);
	dispatchEvent(new PopStateEvent('popstate'));
}

export function Link({ to, children, current }: { to: string; children: ReactNode; current?: boolean }) {
	return (
		<a
			href={to}
			aria-current={current ? 'page' : undefined}
			onClick={(e) => {
				if (e.metaKey || e.ctrlKey) return;
				e.preventDefault();
				navigate(to);
			}}
		>
			{children}
		</a>
	);
}

/** "in 23 minutes", "in 1 hour 5 minutes", "now": time left until `at`, refreshing itself. */
export function useTimeLeft(at: number | null): string | null {
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		if (at === null) return;
		const t = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(t);
	}, [at]);
	if (at === null) return null;
	const s = Math.max(0, Math.round((at - now) / 1000));
	if (s === 0) return 'now';
	const d = Math.floor(s / 86400);
	const h = Math.floor((s % 86400) / 3600);
	const m = Math.floor((s % 3600) / 60);
	const parts = d > 0 ? [[d, 'day'], [h, 'hour']] : h > 0 ? [[h, 'hour'], [m, 'minute']] : m > 0 ? [[m, 'minute']] : [[s, 'second']];
	return `in ${parts
		.filter(([n]) => (n as number) > 0)
		.map(([n, w]) => `${n} ${w}${n === 1 ? '' : 's'}`)
		.join(' ')}`;
}

/** A wait in plain words: "1 hour", "90 minutes", "2 days". */
export function duration(seconds: number): string {
	for (const [size, word] of [
		[86400, 'day'],
		[3600, 'hour'],
		[60, 'minute'],
	] as const) {
		if (seconds >= size && seconds % size === 0) {
			const n = seconds / size;
			return `${n} ${word}${n === 1 ? '' : 's'}`;
		}
	}
	const m = Math.round(seconds / 60);
	return `${m} minute${m === 1 ? '' : 's'}`;
}

/** The time a payment will be sent, and how long until then. */
export function SendsAt({ at }: { at: number }) {
	const left = useTimeLeft(at);
	return (
		<span>
			Sends at {when(at)} ({left === 'now' ? 'any moment now' : left})
		</span>
	);
}

/** How much of a spending limit is used on one network: "0.9 of 3 SOL used so far; the period ends …". */
export function SpendingUsed({ status }: { status: SpendingStatus }) {
	const left = useTimeLeft(status.periodEndsAt);
	return (
		<span>
			{status.periodEndsAt === null
				? status.period.kind === 'calendar'
					? `Nothing counted yet this calendar ${status.period.unit}, of ${limitMoney(status.unit, status.chain, status.limit)}.`
					: `Nothing counted yet of ${limitMoney(status.unit, status.chain, status.limit)}. The next payment starts a period of ${duration(status.period.seconds)}.`
				: `${status.unit === 'usd' ? dollars(status.spent) : status.spent} of ${limitMoney(status.unit, status.chain, status.limit)} used, ${limitMoney(status.unit, status.chain, status.left)} left. The period ends ${
						left === 'now' ? 'any moment now' : `at ${when(status.periodEndsAt)} (${left})`
					}.`}
		</span>
	);
}
