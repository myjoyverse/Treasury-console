import { useConsole } from '../App.tsx';
import { chainName, PageHead } from '../ui.tsx';

/** Who controls what, in plain words. Shown so nobody mistakes the prototype for something it is not. */
export function Trust() {
	const { org, state } = useConsole();
	return (
		<>
			<PageHead title="Who controls what">
				What this prototype depends on, and who could change it. Read this before showing the console to anyone.
			</PageHead>

			<section className="section stack">
				<h2>This is a prototype on test networks</h2>
				<p>
					It runs on Solana devnet, Ethereum Sepolia and Bitcoin testnet4. The coins there are free and have no value. It
					is not secure and must not hold real money.
				</p>
				<p>
					The signing network is ika's devnet pre-alpha. In this pre-alpha, one ika server holds an ordinary key for every
					wallet and could sign anything. The rules below decide what this console asks it to sign; they do not limit what
					that server could do.
				</p>
			</section>

			<section className="section stack">
				<h2>The rules program</h2>
				<p>
					The rules live in a small program on Solana devnet. It decides whether each payment is allowed, held or blocked,
					and only then lets the wallets sign.
				</p>
				<dl className="sheet" style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '0.5rem 1.5rem' }}>
					<dt>Program address</dt>
					<dd className="mono">{org.programAddress || state.programAddress}</dd>
					<dt>Who can replace the program</dt>
					<dd>
						<span className="mono">{org.programUpgradeAuthority ?? 'unknown'}</span>
						<div className="small muted">
							This is the backend's test account. Whoever holds it can replace the rules program with a different one,
							including one with no rules.
						</div>
					</dd>
				</dl>
			</section>

			<section className="section stack">
				<h2>The wallets</h2>
				<p>
					The treasury has two wallets: one for Solana, and one shared by Ethereum and Bitcoin. Both were handed to the
					rules program when the organization was created, so the console can only get a payment signed after the rules
					allow it.
				</p>
				<dl className="sheet" style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '0.5rem 1.5rem' }}>
					{org.wallets.flatMap((w) =>
						w.chains.map((c) => (
							<div key={c} style={{ display: 'contents' }}>
								<dt>{chainName(c)}</dt>
								<dd className="mono">{w.addresses[c]}</dd>
							</div>
						)),
					)}
				</dl>
			</section>

			<section className="section stack">
				<h2>The backend</h2>
				<p>
					A small server on this computer pays the network fees, asks ika to sign payments the rules have cleared, and
					sends them. It never signs as a member: every change is signed by a member's console key or passkey. It does
					hold the test keys that created the wallets and deployed the program.
				</p>
			</section>
		</>
	);
}
