import { useState } from 'react';

import { createPasskey, rules } from '../rules.ts';
import { ErrorNote, navigate, useAction, usePoll } from '../ui.tsx';

/** Opened on a member's phone from the code on the People page. */
export function Join() {
	const index = Number(new URLSearchParams(location.search).get('member'));
	const { data: state, error } = usePoll(() => rules.state(), 30_000);
	const create = useAction();
	const [done, setDone] = useState(false);
	const org = state?.organization;
	const member = org?.members[index];

	return (
		<main className="phone">
			{!state ? (
				error ? <ErrorNote error={error} /> : <p className="muted">Loading…</p>
			) : !org || !member ? (
				<p className="error">This link is not for a member of this treasury. Ask your admin for a new code.</p>
			) : done ? (
				<>
					<div className="done-mark">
						<Tick />
						<h1 style={{ marginTop: '1rem' }}>Passkey created</h1>
						<p className="muted" style={{ margin: '0.75rem auto 0' }}>
							Tell your admin, so they can accept it in the console. Then you can approve payments from this phone.
						</p>
					</div>
					<div className="decide">
						<button type="button" onClick={() => navigate('/approve')}>
							Go to approvals
						</button>
					</div>
				</>
			) : (
				<>
					<p className="who">{org.name} treasury</p>
					<h1>Hi {member.name}</h1>
					<p>
						You approve payments for {org.name} from this phone. Each approval is confirmed with your fingerprint or face,
						through a passkey that stays on this phone.
					</p>
					<p className="small muted">
						Prototype on test networks: no real money is involved. Keep using this same browser on this phone.
					</p>
					<ErrorNote error={create.error} />
					<div className="decide">
						<button
							type="button"
							disabled={create.busy}
							onClick={() =>
								void create.run(async () => {
									await createPasskey(index, member.name, org.name);
									setDone(true);
								})
							}
						>
							{create.busy ? 'Waiting for your phone…' : 'Create a passkey'}
						</button>
					</div>
				</>
			)}
		</main>
	);
}

export function Tick() {
	return (
		<svg viewBox="0 0 48 48" aria-hidden>
			<circle cx="24" cy="24" r="22" fill="var(--allowed-bg)" />
			<path d="M14 25l7 7 13-15" fill="none" stroke="var(--allowed)" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
		</svg>
	);
}
