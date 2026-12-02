import { CHAIN_LABEL, type Chain, type Payment, type PaymentStatus, SYMBOL } from '@treasury/core';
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
	signing: ['Sending', 'allowed'],
	sent: ['Sent', 'allowed'],
	blocked: ['Blocked', 'blocked'],
	rejected: ['Rejected', 'blocked'],
	failed: ['Could not send', 'blocked'],
};

export function StatusWord({ status }: { status: PaymentStatus }) {
	const [text, tone] = STATUS[status];
	return <span className={`status ${tone}`}>{text}</span>;
}

export function money(chain: Chain, amount: string | null) {
	return amount === null ? '—' : `${amount} ${SYMBOL[chain]}`;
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
