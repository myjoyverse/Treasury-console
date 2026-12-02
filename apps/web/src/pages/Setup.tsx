import type { NewMember, Role } from '@treasury/core';
import { useState } from 'react';

import { rules } from '../rules.ts';
import { ErrorNote, useAction } from '../ui.tsx';

const ROLE_HELP: Record<Role, string> = {
	admin: 'Changes rules and people, requests and approves payments',
	approver: 'Requests and approves payments',
	auditor: 'Sees everything, changes nothing',
};

export function Setup({ onDone }: { onDone: () => Promise<void> }) {
	const [name, setName] = useState('');
	const [members, setMembers] = useState<NewMember[]>([
		{ name: '', role: 'admin' },
		{ name: '', role: 'approver' },
		{ name: '', role: 'auditor' },
	]);
	const { busy, error, run } = useAction();

	const set = (i: number, m: Partial<NewMember>) => setMembers(members.map((x, j) => (j === i ? { ...x, ...m } : x)));
	const ready = name.trim() && members.every((m) => m.name.trim());

	return (
		<main className="main" style={{ maxWidth: '44rem', margin: '0 auto' }}>
			<div className="stack" style={{ '--gap': '2rem' } as React.CSSProperties}>
				<header className="page-head">
					<h1>Set up your treasury</h1>
					<p>
						Name your organization and the three people who run it. You can add people later. This prototype uses test
						networks only.
					</p>
				</header>

				<form
					className="sheet stack"
					onSubmit={(e) => {
						e.preventDefault();
						void run(async () => {
							await rules.createOrganization(name.trim(), members.map((m) => ({ ...m, name: m.name.trim() })));
							await onDone();
						});
					}}
				>
					<div className="field">
						<label htmlFor="org-name">Organization name</label>
						<input id="org-name" maxLength={32} value={name} onChange={(e) => setName(e.target.value)} placeholder="Northwind Labs" />
					</div>

					<fieldset style={{ border: 0, padding: 0, margin: '1.5rem 0 0' }}>
						<legend style={{ fontWeight: 650, marginBottom: '0.75rem' }}>People</legend>
						{members.map((m, i) => (
							<div key={i} className="fields" style={{ marginBottom: '1rem', alignItems: 'end' }}>
								<div>
									<label htmlFor={`m-${i}`}>{i === 0 ? 'You' : `Person ${i + 1}`}</label>
									<input
										id={`m-${i}`}
										maxLength={32}
										value={m.name}
										onChange={(e) => set(i, { name: e.target.value })}
										placeholder={['Alex Chen', 'Sam Patel', 'Robin Okafor'][i]}
									/>
								</div>
								<div>
									<label htmlFor={`r-${i}`}>Role</label>
									{i === 0 ? (
										<input id={`r-${i}`} value="Admin" disabled />
									) : (
										<select id={`r-${i}`} value={m.role} onChange={(e) => set(i, { role: e.target.value as Role })}>
											<option value="admin">Admin</option>
											<option value="approver">Approver</option>
											<option value="auditor">Auditor</option>
										</select>
									)}
								</div>
								<p className="small muted" style={{ gridColumn: '1 / -1', marginTop: '-0.5rem' }}>
									{ROLE_HELP[m.role]}
									{i > 0 && m.role !== 'auditor' ? '. Approves from their phone with a passkey.' : ''}
								</p>
							</div>
						))}
					</fieldset>

					<ErrorNote error={error} />
					<div className="row">
						<button type="submit" disabled={!ready || busy}>
							{busy ? 'Creating the organization… (up to a minute)' : 'Create organization'}
						</button>
					</div>
					<p className="small muted">
						This browser becomes your admin console. Its key stays in this browser; you can download a copy later from the
						People page.
					</p>
				</form>

			</div>
		</main>
	);
}
