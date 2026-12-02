import type { Member, NewMember, Role } from '@treasury/core';
import QRCode from 'qrcode';
import { useEffect, useState } from 'react';

import { useConsole } from '../App.tsx';
import { exportConsoleKey, rules } from '../rules.ts';
import { ErrorNote, PageHead, useAction, usePoll, when } from '../ui.tsx';

const ROLE: Record<Role, string> = { admin: 'Admin', approver: 'Approver', auditor: 'Auditor' };
const MAX_MEMBERS = 8;

export function People() {
	const { org, me, state, reload } = useConsole();
	const isAdmin = me?.role === 'admin';
	const pending = usePoll(() => rules.pendingPasskeys(), 4000);
	const accept = useAction();
	const [inviting, setInviting] = useState<number | null>(null);

	return (
		<>
			<PageHead title="People">
				Who belongs to the treasury and what they can do. Approvers approve payments on their phone with a passkey: the
				phone's fingerprint or face unlock.
			</PageHead>

			{isAdmin && (pending.data?.length ?? 0) > 0 && (
				<section className="section">
					<div className="sheet stack" style={{ borderColor: 'var(--held)' }}>
						<h3>Passkeys waiting for you</h3>
						{pending.data!.map((p) => (
							<div key={p.credentialId} className="spread">
								<span>
									<strong>{p.memberName}</strong> created a passkey on a phone ({when(p.createdAt)}). Accept it only if that
									person told you they just did this.
								</span>
								<button
									type="button"
									disabled={accept.busy}
									onClick={() =>
										void accept.run(async () => {
											await rules.acceptPasskey(p.credentialId);
											await Promise.all([reload(), pending.reload()]);
											setInviting(null);
										})
									}
								>
									{accept.busy ? 'Accepting…' : 'Accept passkey'}
								</button>
							</div>
						))}
						<ErrorNote error={accept.error} />
					</div>
				</section>
			)}

			<section className="section">
				<div>
					{org.members.map((m) => (
						<div className="member" key={m.index}>
							<div>
								<strong>{m.name}</strong>
								{m.key === me?.key && <span className="muted"> (you, on this browser)</span>}
								<div className="small muted">
									{ROLE[m.role]}
									{m.role !== 'auditor' && (m.hasPasskey ? '. Passkey set up.' : '. No passkey yet.')}
								</div>
							</div>
							{isAdmin && m.role !== 'auditor' && m.key !== me?.key && (
								<button type="button" className="secondary" onClick={() => setInviting(inviting === m.index ? null : m.index)}>
									{m.hasPasskey ? 'Replace passkey' : 'Set up their phone'}
								</button>
							)}
							{inviting === m.index && (
								<div style={{ gridColumn: '1 / -1' }}>
									<PhoneInvite member={m} phoneUrl={state.phoneUrl} permanent={state.phonePermanent} />
								</div>
							)}
						</div>
					))}
				</div>
			</section>

			{isAdmin && org.members.length < MAX_MEMBERS && <AddMember />}

			{me && (
				<section className="section">
					<h2>This browser's console key</h2>
					<p className="muted" style={{ margin: '0.5rem 0 1rem' }}>
						This browser acts as {me.name} using a test key stored in it. Download a copy to use the console from another
						browser. Anyone with the file can act as you.
					</p>
					<button
						type="button"
						className="secondary"
						onClick={() => {
							const a = document.createElement('a');
							a.href = URL.createObjectURL(new Blob([exportConsoleKey()], { type: 'application/json' }));
							a.download = `treasury-console-key-${me.name.replace(/\W+/g, '-').toLowerCase()}.json`;
							a.click();
						}}
					>
						Download console key
					</button>
				</section>
			)}
		</>
	);
}

function PhoneInvite({ member, phoneUrl, permanent }: { member: Member; phoneUrl: string | null; permanent: boolean }) {
	const [qr, setQr] = useState<string | null>(null);
	const link = phoneUrl ? `${phoneUrl}/join?member=${member.index}` : null;
	useEffect(() => {
		if (link) QRCode.toDataURL(link, { margin: 1, scale: 6, color: { dark: '#14302a', light: '#ffffff' } }).then(setQr);
	}, [link]);

	if (!link) {
		return (
			<p className="notice" style={{ marginTop: '0.75rem' }}>
				Phones need a secure web address to reach this console. In a terminal, run <code>npm run phone</code> and keep it
				running; a code to scan appears here.
			</p>
		);
	}
	return (
		<div className="qr sheet" style={{ marginTop: '0.75rem' }}>
			{qr ? <img src={qr} alt={`Code to scan for ${member.name}`} /> : <div />}
			<div className="stack" style={{ '--gap': '0.5rem' } as React.CSSProperties}>
				<p>
					<strong>{member.name}</strong> scans this with their phone's camera and creates a passkey. Then accept it at
					the top of this page.
				</p>
				<p className="small muted mono">{link}</p>
				<p className="small muted">
					{permanent
						? 'This address stays the same when the phone link restarts, so passkeys keep working.'
						: 'This is a temporary address: it changes each time the phone link restarts, and passkeys then need setting up again. The README explains how to get a permanent one.'}
				</p>
			</div>
		</div>
	);
}

function AddMember() {
	const { reload } = useConsole();
	const [m, setM] = useState<NewMember>({ name: '', role: 'approver' });
	const add = useAction();
	return (
		<section className="section">
			<h2>Add a person</h2>
			<form
				className="sheet"
				style={{ marginTop: '1rem' }}
				onSubmit={(e) => {
					e.preventDefault();
					void add.run(async () => {
						await rules.addMember({ ...m, name: m.name.trim() });
						await reload();
						setM({ name: '', role: 'approver' });
					});
				}}
			>
				<div className="fields">
					<div>
						<label htmlFor="am-name">Name</label>
						<input id="am-name" maxLength={32} value={m.name} onChange={(e) => setM({ ...m, name: e.target.value })} />
					</div>
					<div>
						<label htmlFor="am-role">Role</label>
						<select id="am-role" value={m.role} onChange={(e) => setM({ ...m, role: e.target.value as Role })}>
							<option value="admin">Admin</option>
							<option value="approver">Approver</option>
							<option value="auditor">Auditor</option>
						</select>
					</div>
				</div>
				<ErrorNote error={add.error} />
				<div className="row" style={{ marginTop: '1rem' }}>
					<button type="submit" className="secondary" disabled={!m.name.trim() || add.busy}>
						{add.busy ? 'Adding…' : 'Add person'}
					</button>
				</div>
			</form>
		</section>
	);
}
