import type { Member, Organization } from '@treasury/core';
import { createContext, useContext, useEffect, useState } from 'react';

import { History } from './pages/History.tsx';
import { Overview } from './pages/Overview.tsx';
import { Payments } from './pages/Payments.tsx';
import { People } from './pages/People.tsx';
import { Rules } from './pages/Rules.tsx';
import { Setup } from './pages/Setup.tsx';
import { Trust } from './pages/Trust.tsx';
import { Approve } from './phone/Approve.tsx';
import { Join } from './phone/Join.tsx';
import { type ConsoleState, consoleKey, rules } from './rules.ts';
import { ErrorNote, Link, usePoll } from './ui.tsx';

interface ConsoleContext {
	state: ConsoleState;
	org: Organization;
	/** The member using this console, if this browser's key is a member. */
	me: Member | null;
	reload: () => Promise<void>;
}

const Ctx = createContext<ConsoleContext | null>(null);
export const useConsole = () => useContext(Ctx)!;

function usePath() {
	const [path, setPath] = useState(location.pathname);
	useEffect(() => {
		const on = () => setPath(location.pathname);
		addEventListener('popstate', on);
		return () => removeEventListener('popstate', on);
	}, []);
	return path;
}

const PAGES = [
	{ path: '/', label: 'Overview', page: Overview },
	{ path: '/payments', label: 'Payments', page: Payments },
	{ path: '/rules', label: 'Rules', page: Rules },
	{ path: '/people', label: 'People', page: People },
	{ path: '/history', label: 'History', page: History },
	{ path: '/trust', label: 'Who controls what', page: Trust },
];

export function App() {
	const path = usePath();
	if (path.startsWith('/join')) return <Join />;
	if (path.startsWith('/approve')) return <Approve />;
	return <Console path={path} />;
}

function Console({ path }: { path: string }) {
	const { data: state, error, reload } = usePoll(() => rules.state(), 8000);

	if (!state) {
		return (
			<main className="main">
				{error ? <ErrorNote error={error} /> : <p className="muted">Loading…</p>}
			</main>
		);
	}
	if (!state.organization) return <Setup onDone={reload} />;

	const org = state.organization;
	const myKey = consoleKey().publicKey.toBase58();
	const me = org.members.find((m) => m.key === myKey) ?? null;
	const current = PAGES.find((p) => (p.path === '/' ? path === '/' : path.startsWith(p.path))) ?? PAGES[0];
	const Page = current.page;

	return (
		<Ctx.Provider value={{ state, org, me, reload }}>
			<div className="shell">
				<aside className="rail">
					<div className="org">
						{org.name}
						<small>Treasury</small>
					</div>
					<nav aria-label="Console">
						{PAGES.map((p) => (
							<Link key={p.path} to={p.path} current={p === current}>
								{p.label}
							</Link>
						))}
					</nav>
					<div className="foot">
						{me ? (
							<>
								Signed in as {me.name}
								<br />
								{me.role === 'admin' ? 'Admin' : me.role === 'approver' ? 'Approver' : 'Auditor'}
							</>
						) : (
							'View only: this browser is not a member'
						)}
					</div>
				</aside>
				<div>
					<div className="testnet-note">
						Prototype on test networks. Test coins only, nothing here has real value, and it is not secure.
					</div>
					<main className="main">
						<ErrorNote error={error} />
						<Page />
					</main>
				</div>
			</div>
		</Ctx.Provider>
	);
}
