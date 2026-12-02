import type { HistoryKind } from '@treasury/core';
import { useState } from 'react';

import { rules } from '../rules.ts';
import { ErrorNote, Link, PageHead, usePoll, when } from '../ui.tsx';

const FILTERS: { label: string; kinds: HistoryKind[] | null }[] = [
	{ label: 'Everything', kinds: null },
	{ label: 'Rule and people changes', kinds: ['organization', 'member', 'passkey', 'rules', 'recipients', 'freeze', 'wallet'] },
	{ label: 'Payments', kinds: ['payment', 'signing', 'sent'] },
	{ label: 'Approvals and cancellations', kinds: ['decision', 'cancel'] },
];

export function History() {
	const { data, error } = usePoll(() => rules.getHistory(), 10_000);
	const [filter, setFilter] = useState(0);
	const kinds = FILTERS[filter].kinds;
	const shown = (data ?? []).filter((h) => !kinds || kinds.includes(h.kind));

	return (
		<>
			<PageHead title="History">
				Every rule, change, approval and payment, newest first. Each entry is read from the public record the rules
				program writes, so nobody can edit it afterwards.
			</PageHead>
			<div className="row" role="group" aria-label="Show" style={{ marginBottom: '1.5rem' }}>
				{FILTERS.map((f, i) => (
					<button key={f.label} type="button" className={i === filter ? '' : 'secondary'} aria-pressed={i === filter} onClick={() => setFilter(i)}>
						{f.label}
					</button>
				))}
			</div>
			<ErrorNote error={error} />
			{!data ? (
				<p className="muted">Reading the record…</p>
			) : shown.length === 0 ? (
				<p className="muted">Nothing here yet.</p>
			) : (
				<ol className="timeline">
					{shown.map((h, i) => (
						<li key={`${h.signature}:${i}`} className={`k-${h.kind}`}>
							<div className="when">
								{when(h.at)}
								{h.by && ` by ${h.by}`}
							</div>
							<div>
								{h.paymentId ? <Link to={`/payments/${h.paymentId}`}>{h.text}</Link> : h.text}
							</div>
						</li>
					))}
				</ol>
			)}
		</>
	);
}
