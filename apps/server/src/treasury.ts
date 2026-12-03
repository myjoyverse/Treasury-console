/**
 * The pre-alpha implementation of the treasury: our rules program on Solana
 * devnet, and ika's devnet pre-alpha for signing.
 *
 * The browser never sees a backend key. A member's action is a Solana
 * transaction that the backend prepares, the member's console key signs,
 * and the backend then pays for and sends. The backend checks that the
 * transaction it is asked to pay for is exactly the one it prepared.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import {
	bitcoin as btc,
	type Balance,
	CHAIN_BY_INDEX,
	CHAINS,
	type CoinPrice,
	type Chain,
	ethereum as eth,
	fromBaseUnits,
	type HistoryEntry,
	type NewMember,
	type Organization,
	type Payment,
	PRICE_MAX_AGE_SECONDS,
	type PaymentDraft,
	program as P,
	type RuleDecision,
	type RuleTemplate,
	solana as sol,
	SYMBOL,
	toBaseUnits,
	type Wallet,
} from '@treasury/core';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from '@solana/web3.js';

import * as data from './chain-data.ts';
import { type Deployment, env, paths, readDeployment, readJson, readKeypair, writeJson } from './config.ts';
import { connectIka, type DWallet, dWalletFromJson, type Ika, signWithVoucher, transferDWallet } from './ika.ts';
import { fetchSignedPrice, NoPriceService, placeSignedPrice } from './pyth.ts';
import { accountData, confirm, send } from './solana.ts';

const SIGNATURE_VOUCHER_DIGEST_OFFSET = 34;

/** A transfer the network put in a block and rejected. Sending it again cannot help. */
class Rejected extends Error {
	constructor(readonly txid: string) {
		super('The Ethereum network rejected the transfer, so the coins did not move. The network fee was still charged.');
	}
}

interface SentRecord {
	txid: string | null;
	error: string | null;
	attempts: number;
	/** The transfer the network rejected, when that is why it failed. */
	rejectedTxid?: string;
	/** When it was sent, in milliseconds. */
	at?: number;
}

interface Prepared {
	message: string;
	signer: string;
	expires: number;
	after?: () => Promise<void>;
}

export class Treasury {
	readonly e = env();
	readonly connection = new Connection(this.e.solanaRpc, 'confirmed');
	readonly feePayer: Keypair;
	readonly programId: PublicKey;
	deployment: Deployment;
	private ikaPromise: Promise<Ika> | null = null;
	private prepared = new Map<string, Prepared>();
	private historyCache = new Map<string, HistoryEntry[]>();
	private executing = false;

	constructor() {
		const deployment = readDeployment();
		if (!deployment) throw new Error('Run `npm run setup` first.');
		this.deployment = deployment;
		this.feePayer = readKeypair(paths.feePayer);
		this.programId = new PublicKey(deployment.programId);
	}

	ika(): Promise<Ika> {
		this.ikaPromise ??= connectIka(
			this.connection,
			new PublicKey(this.deployment.ikaProgramId),
			this.e.ikaGrpc,
			Uint8Array.from(Buffer.from(readFileSync(paths.rootSeed, 'utf8').trim(), 'hex')),
		);
		return this.ikaPromise;
	}

	dWallet(curve: 'ED25519' | 'SECP256K1'): { dWallet: DWallet; address: PublicKey } {
		const info = this.deployment.dwallets[curve];
		if (!info) throw new Error(`No ${curve} wallet yet. Run \`npm run setup\`.`);
		return {
			dWallet: dWalletFromJson(readFileSync(paths.dwallet(curve), 'utf8')),
			address: new PublicKey(info.address),
		};
	}

	orgAddress(): PublicKey | null {
		return this.deployment.orgKey ? P.orgAddress(this.programId, new PublicKey(this.deployment.orgKey)) : null;
	}

	// ── Reading ──

	private async rawOrg() {
		const address = this.orgAddress();
		if (!address) return null;
		const d = await accountData(this.connection, address);
		return d ? { address, org: P.decodeOrg(d) } : null;
	}

	private async upgradeAuthority(): Promise<string | null> {
		const [programData] = PublicKey.findProgramAddressSync(
			[this.programId.toBuffer()],
			new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'),
		);
		const d = await accountData(this.connection, programData);
		// UpgradeableLoaderState::ProgramData: tag(4) slot(8) Option<Pubkey>(1+32)
		if (!d || d.length < 45) return null;
		return d[12] === 1 ? new PublicKey(d.subarray(13, 45)).toBase58() : 'nobody (the program can no longer change)';
	}

	/** The wallets: from the organization once it exists, else from setup. */
	walletsFromSetup(): Wallet[] {
		const wallets: Wallet[] = [];
		for (const curve of ['ED25519', 'SECP256K1'] as const) {
			if (!this.deployment.dwallets[curve]) continue;
			const { dWallet, address } = this.dWallet(curve);
			const pk = Uint8Array.from(dWallet.publicKey);
			wallets.push(
				curve === 'ED25519'
					? { id: P.walletAddress(this.programId, address).toBase58(), chains: ['solana'], addresses: { solana: sol.solanaAddress(pk) } }
					: {
							id: P.walletAddress(this.programId, address).toBase58(),
							chains: ['ethereum', 'bitcoin'],
							addresses: { ethereum: eth.ethereumAddress(pk), bitcoin: btc.bitcoinAddress(pk) },
						},
			);
		}
		return wallets;
	}

	async organization(): Promise<Organization | null> {
		const raw = await this.rawOrg();
		if (!raw) return null;
		return P.orgFromProgram(raw.address, raw.org, this.walletsFromSetup(), this.programId, await this.upgradeAuthority());
	}

	async balances(): Promise<Balance[]> {
		const out: Balance[] = [];
		for (const w of this.walletsFromSetup()) {
			for (const chain of w.chains) {
				const address = w.addresses[chain]!;
				try {
					const value =
						chain === 'solana'
							? await data.solanaBalance(this.connection, new PublicKey(address))
							: chain === 'ethereum'
								? await data.ethBalance(this.e.sepoliaRpc, address)
								: await data.btcBalance(this.e.mempoolApi, address);
					out.push({ chain, address, amount: fromBaseUnits(chain, value), error: null });
				} catch (err) {
					out.push({ chain, address, amount: null, error: (err as Error).message });
				}
			}
		}
		return out;
	}

	private sent(): Record<string, SentRecord> {
		return readJson<Record<string, SentRecord>>(paths.sent, {});
	}

	private async rawPayments(org: PublicKey) {
		const accounts = await this.connection.getProgramAccounts(this.programId, {
			commitment: 'confirmed',
			filters: [
				{ memcmp: { offset: 0, bytes: P.coder.accounts.memcmp('Payment').bytes! } },
				{ memcmp: { offset: 8, bytes: org.toBase58() } },
			],
		});
		return accounts.map((a) => ({ address: a.pubkey, payment: P.decodePayment(a.account.data) }));
	}

	async payments(): Promise<Payment[]> {
		const org = await this.organization();
		if (!org) return [];
		const sent = this.sent();
		const list = (await this.rawPayments(new PublicKey(org.id))).map(({ address, payment }) => {
			const p = P.paymentFromProgram(address, payment, org);
			const s = sent[p.id];
			if (s?.txid) {
				p.status = 'sent';
				p.txid = s.txid;
				p.explorerUrl =
					p.chain === 'solana' ? sol.solanaExplorerUrl(s.txid) : p.chain === 'ethereum' ? eth.ethExplorerUrl(s.txid) : btc.btcExplorerUrl(s.txid);
			} else if (s?.error && s.attempts >= 3) {
				p.status = 'failed';
				p.error = s.error;
				if (s.rejectedTxid) p.explorerUrl = eth.ethExplorerUrl(s.rejectedTxid);
			} else if (s?.error) {
				p.error = s.error;
			}
			return p;
		});
		return list.sort((a, b) => b.number - a.number);
	}

	async history(): Promise<HistoryEntry[]> {
		const org = await this.organization();
		const address = this.orgAddress();
		if (!org || !address) return [];
		const signatures = await this.connection.getSignaturesForAddress(address, { limit: 200 }, 'confirmed');
		const entries: HistoryEntry[] = [];
		for (const s of signatures) {
			if (s.err) continue;
			let cached = this.historyCache.get(s.signature);
			if (!cached) {
				const tx = await this.connection.getTransaction(s.signature, {
					commitment: 'confirmed',
					maxSupportedTransactionVersion: 0,
				});
				const at = (tx?.blockTime ?? s.blockTime ?? 0) * 1000;
				cached = P.parseEventsFor(this.programId, tx?.meta?.logMessages ?? [])
					.map((ev) => P.eventToHistory(ev, org.members, at, s.signature))
					.filter((x): x is HistoryEntry => x !== null);
				this.historyCache.set(s.signature, cached);
			}
			entries.push(...cached);
		}
		const payments = await this.payments();
		const byId = new Map(payments.map((p) => [p.id, p]));
		const sent = this.sent();
		const out = entries.map((h) => {
			const p = h.paymentId ? byId.get(h.paymentId) : undefined;
			if (!p) return h;
			if (h.kind === 'decision') return { ...h, text: `Payment #${p.number}: ${h.text.charAt(0).toLowerCase()}${h.text.slice(1)}` };
			if (h.kind === 'signing') return { ...h, text: `Payment #${p.number} cleared by the rules and passed on for signing` };
			return h;
		});
		for (const p of payments) {
			const s = sent[p.id];
			if (p.status === 'sent' && p.txid) {
				out.push({
					kind: 'sent',
					text: `Payment #${p.number} of ${p.amount} ${SYMBOL[p.chain]} sent to ${p.toName ?? shorten(p.to)}`,
					by: null,
					at: s?.at ?? p.createdAt,
					signature: p.txid,
					paymentId: p.id,
				});
			} else if (p.status === 'failed') {
				out.push({
					kind: 'sent',
					text: `Payment #${p.number} could not be sent: ${p.error}`,
					by: null,
					at: s?.at ?? p.createdAt,
					signature: '',
					paymentId: p.id,
				});
			}
		}
		return out.sort((a, b) => b.at - a.at);
	}

	/**
	 * The coin's dollar price from the account Pyth keeps on devnet, read
	 * the way the rules program reads it. Null when there is none.
	 */
	async pythPrice(chain: Chain): Promise<P.PythPrice | null> {
		const info = await this.connection.getAccountInfo(P.pythPriceAccount(chain), 'confirmed');
		return info ? P.decodePythPrice(chain, info.owner, info.data) : null;
	}

	private refreshing: Partial<Record<Chain, Promise<P.PythPrice | null>>> = {};
	/** Whether Pyth's price service last handed out a price; null before the first try. */
	private priceServiceWorks: boolean | null = null;

	/**
	 * The coin's price for a payment request or a check. When the one on
	 * devnet is close to ten minutes old, fetch Pyth's newest signed price
	 * and place it in the same account first. If that cannot be done, the
	 * old price is returned and the rules program blocks on it.
	 */
	async recentPrice(chain: Chain): Promise<P.PythPrice | null> {
		const price = await this.pythPrice(chain);
		// Refresh two minutes before the rules program would stop using it.
		if (price && Date.now() / 1000 - price.publishedAt <= PRICE_MAX_AGE_SECONDS - 120) return price;
		this.refreshing[chain] ??= (async () => {
			try {
				const signed = await fetchSignedPrice(this.e.pythPriceService, this.e.pythApiKey, chain);
				this.priceServiceWorks = true;
				await placeSignedPrice(this.connection, this.feePayer, signed);
				return await this.pythPrice(chain);
			} catch (err) {
				if (err instanceof NoPriceService) this.priceServiceWorks = false;
				console.warn(`Could not refresh the ${SYMBOL[chain]} price: ${(err as Error).message}`);
				return price;
			} finally {
				delete this.refreshing[chain];
			}
		})();
		return this.refreshing[chain]!;
	}

	/** Each coin's dollar price as dollar limits would use it right now. */
	async coinPrices(): Promise<CoinPrice[]> {
		const out: CoinPrice[] = [];
		const stale: Chain[] = [];
		for (const chain of CHAINS) {
			const price = await this.pythPrice(chain);
			if (!price) continue;
			const fresh = P.priceIsFresh(price, Math.floor(Date.now() / 1000));
			if (!fresh) stale.push(chain);
			out.push({ chain, usd: P.priceInDollars(price), publishedAt: price.publishedAt * 1000, fresh, refreshable: false });
		}
		// Find out once whether a newer price can be fetched, without placing it.
		if (stale.length > 0 && this.priceServiceWorks === null) {
			this.priceServiceWorks = await fetchSignedPrice(this.e.pythPriceService, this.e.pythApiKey, stale[0]).then(
				() => true,
				() => false,
			);
		}
		for (const p of out) p.refreshable = !p.fresh && this.priceServiceWorks === true;
		return out;
	}

	/** What the rules would decide if the member with this key asked for the payment. */
	async checkPayment(draft: PaymentDraft, memberKey: string | null): Promise<RuleDecision> {
		const org = await this.organization();
		if (!org) throw new Error('Create the organization first');
		const member = org.members.find((m) => m.key === memberKey);
		const price = P.needsPrice(org.rules, draft.chain) ? await this.recentPrice(draft.chain) : null;
		return P.previewDecision(org, member?.index ?? null, draft.chain, draft.to, toBaseUnits(draft.chain, draft.amount), Date.now(), price);
	}

	// ── Member actions: prepare, the member signs, then submit ──

	/** A transaction for `signer` to sign. The backend pays the fee. */
	async prepare(signer: PublicKey, instructions: TransactionInstruction[], after?: () => Promise<void>, extraSigners: Keypair[] = []) {
		const tx = new Transaction().add(...instructions);
		tx.feePayer = this.feePayer.publicKey;
		tx.recentBlockhash = (await this.connection.getLatestBlockhash('confirmed')).blockhash;
		if (extraSigners.length) tx.partialSign(...extraSigners);
		const id = randomUUID();
		const message = tx.serializeMessage().toString('base64');
		this.prepared.set(id, { message, signer: signer.toBase58(), expires: Date.now() + 90_000, after });
		return { id, transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64') };
	}

	/** Pay for and send a transaction the member signed. */
	async submit(id: string, signedBase64: string): Promise<string> {
		const p = this.prepared.get(id);
		if (!p || p.expires < Date.now()) throw new Error('This request expired. Try again.');
		this.prepared.delete(id);
		const tx = Transaction.from(Buffer.from(signedBase64, 'base64'));
		if (tx.serializeMessage().toString('base64') !== p.message) {
			throw new Error('The signed transaction is not the one prepared');
		}
		const memberSig = tx.signatures.find((s) => s.publicKey.toBase58() === p.signer);
		if (!memberSig?.signature) throw new Error('The member did not sign');
		tx.partialSign(this.feePayer);
		if (!tx.verifySignatures()) throw new Error('A signature does not verify');
		const signature = await this.connection.sendRawTransaction(tx.serialize(), { preflightCommitment: 'confirmed' });
		await confirm(this.connection, signature, 'confirmed');
		if (p.after) await p.after();
		return signature;
	}

	/** For scripts and tests: prepare, sign with a local key, submit. */
	async actAs(member: Keypair, prepared: Promise<{ id: string; transaction: string }>): Promise<string> {
		const { id, transaction } = await prepared;
		const tx = Transaction.from(Buffer.from(transaction, 'base64'));
		tx.partialSign(member);
		return this.submit(id, tx.serialize({ requireAllSignatures: false }).toString('base64'));
	}

	private async requireOrg() {
		const raw = await this.rawOrg();
		if (!raw) throw new Error('Create the organization first');
		return raw;
	}

	/**
	 * Create the organization, with `admin` as its first admin, and put both
	 * wallets under it. Other members get a placeholder key: they approve
	 * with passkeys on their phones.
	 */
	async prepareCreateOrg(admin: PublicKey, name: string, members: NewMember[]) {
		if (this.orgAddress() && (await this.rawOrg())) throw new Error('This console already has an organization');
		const orgKey = Keypair.generate().publicKey;
		const org = P.orgAddress(this.programId, orgKey);
		const ed = this.dWallet('ED25519');
		const k1 = this.dWallet('SECP256K1');
		const ika = await this.ika();
		const instructions = [
			P.ix.createOrg(this.programId, {
				orgKey,
				name,
				signerRequestKey: ika.requestPublicKey,
				members: members.map((m, i) => ({
					key: i === 0 ? admin : Keypair.generate().publicKey,
					role: m.role,
					name: m.name,
				})),
				creator: admin,
				payer: this.feePayer.publicKey,
			}),
			...[ed.address, k1.address].map((dwallet) =>
				P.ix.registerWallet(this.programId, {
					org,
					dwallet,
					dwalletOwner: this.feePayer.publicKey,
					admin,
					payer: this.feePayer.publicKey,
				}),
			),
		];
		return this.prepare(admin, instructions, async () => {
			this.deployment.orgKey = orgKey.toBase58();
			writeJson(paths.deployment, this.deployment);
			await this.handOverWallets();
		});
	}

	/** Give both dWallets to the rules program. After this, only the rules decide what they sign. */
	async handOverWallets(): Promise<void> {
		const ika = await this.ika();
		const [authority] = P.cpiAuthority(this.programId);
		for (const curve of ['ED25519', 'SECP256K1'] as const) {
			const info = this.deployment.dwallets[curve];
			if (!info || info.handedOver) continue;
			await transferDWallet(ika, this.connection, this.feePayer, curve, this.dWallet(curve).dWallet, authority);
			info.handedOver = true;
			writeJson(paths.deployment, this.deployment);
		}
	}

	async prepareAdmin(admin: PublicKey, build: (org: PublicKey) => TransactionInstruction) {
		const { address } = await this.requireOrg();
		return this.prepare(admin, [build(address)]);
	}

	async prepareSubmitPayment(proposer: PublicKey, draft: PaymentDraft) {
		const { address, org } = await this.requireOrg();
		const amount = toBaseUnits(draft.chain, draft.to ? draft.amount : '0');
		const recipient = P.addressToBytes(draft.chain, draft.to);
		const curve = draft.chain === 'solana' ? 'ED25519' : 'SECP256K1';
		const wallet = P.walletAddress(this.programId, this.dWallet(curve).address);
		let ethArgs;
		let btcFee;
		if (draft.chain === 'ethereum') {
			const fees = await data.ethFees(this.e.sepoliaRpc);
			const from = eth.ethereumAddress(Uint8Array.from(this.dWallet('SECP256K1').dWallet.publicKey));
			let gasLimit: bigint;
			try {
				gasLimit = await data.ethTransferGas(this.e.sepoliaRpc, from, draft.to.trim(), amount);
			} catch (err) {
				// The network refuses to estimate a transfer the wallet cannot afford.
				throw new Error(/insufficient funds/i.test((err as Error).message) ? 'The treasury does not hold enough ETH for this payment and its network fee.' : (err as Error).message);
			}
			if (gasLimit > eth.ETH_MAX_GAS) throw new Error('This transfer needs more network fee units than the rules allow.');
			const cap = eth.ETH_FEE_CAP_WEI / gasLimit;
			ethArgs = {
				chainId: eth.SEPOLIA_CHAIN_ID,
				maxPriorityFeePerGas: fees.maxPriorityFeePerGas < cap ? fees.maxPriorityFeePerGas : cap,
				maxFeePerGas: fees.maxFeePerGas < cap ? fees.maxFeePerGas : cap,
				gasLimit,
			};
		}
		if (draft.chain === 'bitcoin') {
			const rate = await data.btcFeeRate(this.e.mempoolApi);
			btcFee = BigInt(Math.min(50_000, rate * data.btcVbytes(2)));
		}
		// A limit in dollars needs the coin's price. The rules program checks
		// that it is Pyth's and recent; an old one blocks the payment.
		const rules: RuleTemplate[] = org.rules.slice(0, org.rule_count).map(P.ruleFromProgram);
		const price = P.needsPrice(rules, draft.chain) && (await this.recentPrice(draft.chain)) ? P.pythPriceAccount(draft.chain) : undefined;
		const { payment, instruction } = P.ix.proposePayment(this.programId, {
			price,
			org: address,
			paymentIndex: BigInt(org.payment_count.toString()),
			wallet,
			proposer,
			payer: this.feePayer.publicKey,
			chain: draft.chain,
			recipient,
			amount,
			memo: draft.memo,
			eth: ethArgs,
			btcFee,
		});
		const prepared = await this.prepare(proposer, [instruction], async () => {
			void this.runExecutor();
		});
		return { ...prepared, paymentId: payment.toBase58() };
	}

	/**
	 * A passkey approval, rejection or cancellation, sent by the phone. Only
	 * the backend's fee payer signs; the rules program checks the passkey.
	 */
	async actWithPasskey(a: {
		paymentId: string;
		memberIndex: number;
		action: P.PaymentAction;
		authenticatorData: Uint8Array;
		clientDataJson: Uint8Array;
		signature: Uint8Array;
	}): Promise<string> {
		const { address, org } = await this.requireOrg();
		const member = org.members[a.memberIndex];
		if (!member?.has_passkey) throw new Error('This member has no passkey yet');
		const clientDataHash = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(a.clientDataJson)));
		const payment = new PublicKey(a.paymentId);
		const instructions = [
			P.secp256r1Instruction(Uint8Array.from(member.passkey), a.signature, a.authenticatorData, clientDataHash),
			a.action === 'cancel'
				? P.ix.cancelWithPasskey(this.programId, address, payment, a.memberIndex, a.clientDataJson)
				: P.ix.decideWithPasskey(this.programId, address, payment, a.memberIndex, a.action === 'approve', a.clientDataJson),
		];
		const signature = await send(this.connection, this.feePayer, instructions);
		void this.runExecutor();
		return signature;
	}

	// ── The executor: ready payments get vouchers, signatures, and go out ──

	async runExecutor(): Promise<void> {
		if (this.executing) return;
		this.executing = true;
		try {
			const raw = await this.rawOrg();
			if (!raw) return;
			const sent = this.sent();
			for (const { address, payment } of await this.rawPayments(raw.address)) {
				const id = address.toBase58();
				const record = sent[id];
				if (record?.txid || (record && record.attempts >= 3)) continue;
				const status = payment.status as number;
				if (status !== 1 && status !== 4) continue; // ready or signing
				// Approved payments wait while frozen, and until their time lock ends.
				if (status === 1 && raw.org.frozen) continue;
				if (status === 1 && Number(payment.release_at.toString()) * 1000 > Date.now()) continue;
				try {
					const txid = await this.carryOut(raw.address, address, raw.org.frozen);
					sent[id] = { txid, error: null, attempts: (record?.attempts ?? 0) + 1, at: Date.now() };
				} catch (err) {
					const message = (err as Error).message;
					// The network's clock can trail ours by a few seconds: try again next round.
					if (message.includes('TimeLocked')) continue;
					console.error(`payment ${id}:`, err);
					sent[id] =
						err instanceof Rejected
							? { txid: null, error: message, attempts: 3, rejectedTxid: err.txid, at: Date.now() }
							: { txid: null, error: message.split('\n')[0], attempts: (record?.attempts ?? 0) + 1, at: Date.now() };
				}
				writeJson(paths.sent, sent);
			}
		} finally {
			this.executing = false;
		}
	}

	/** Issue the vouchers (if not yet), get the signatures, and broadcast. Returns the chain's txid. */
	private async carryOut(org: PublicKey, paymentAddress: PublicKey, frozen: boolean): Promise<string> {
		const ika = await this.ika();
		let p = P.decodePayment((await accountData(this.connection, paymentAddress))!);
		const chain: Chain = CHAIN_BY_INDEX[p.chain];
		const curve = chain === 'solana' ? 'ED25519' : 'SECP256K1';
		const { dWallet, address: dwalletAddress } = this.dWallet(curve);
		const wallet = P.walletAddress(this.programId, dwalletAddress);
		const pk = Uint8Array.from(dWallet.publicKey);

		if (p.status === 1) {
			if (frozen) throw new Error('Payments are frozen');
			let solanaBlockhash: Uint8Array | undefined;
			let btcInputs: btc.BtcInput[] | undefined;
			if (chain === 'solana') {
				const { blockhash } = await this.connection.getLatestBlockhash('finalized');
				solanaBlockhash = new PublicKey(blockhash).toBytes();
			}
			if (chain === 'bitcoin') {
				btcInputs = await this.pickUtxos(btc.bitcoinAddress(pk), BigInt(p.amount.toString()) + BigInt(p.btc_fee.toString()));
			}
			const { instruction } = P.ix.executePayment(this.programId, {
				org,
				wallet,
				payment: paymentAddress,
				dwallet: dwalletAddress,
				coordinator: ika.coordinator,
				ikaProgram: ika.ikaProgramId,
				payer: this.feePayer.publicKey,
				solanaBlockhash,
				btcInputs,
			});
			const { ComputeBudgetProgram } = await import('@solana/web3.js');
			// The ika network reads Solana at finalized commitment.
			await send(this.connection, this.feePayer, [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }), instruction], [], 'finalized');
			p = P.decodePayment((await accountData(this.connection, paymentAddress))!);
		}

		// Rebuild exactly what the program built, from the payment's fields.
		const to = Uint8Array.from(p.recipient.slice(0, p.recipient_len));
		const amount = BigInt(p.amount.toString());
		const vouchers = Array.from({ length: p.voucher_count }, (_, i) => P.voucherAddress(this.programId, paymentAddress, i));
		let messages: Uint8Array[];
		let assemble: (sigs: Uint8Array[]) => { raw: string; send: () => Promise<string> };
		if (chain === 'solana') {
			const m = sol.solanaTransferMessage(pk, to, amount, Uint8Array.from(p.solana_blockhash));
			messages = [m];
			assemble = ([s]) => {
				const raw = Buffer.from(sol.solanaSignedTransaction(m, s)).toString('base64');
				return {
					raw,
					send: async () => {
						const sig = await this.connection.sendRawTransaction(Buffer.from(raw, 'base64'), { skipPreflight: false });
						await confirm(this.connection, sig, 'confirmed');
						return sig;
					},
				};
			};
		} else if (chain === 'ethereum') {
			const tx: eth.EthTransfer = {
				chainId: Number(p.eth_chain_id.toString()),
				nonce: BigInt(p.eth_nonce.toString()),
				maxPriorityFeePerGas: BigInt(p.eth_max_priority_fee_per_gas.toString()),
				maxFeePerGas: BigInt(p.eth_max_fee_per_gas.toString()),
				gasLimit: BigInt(p.eth_gas_limit.toString()),
				to: P.bytesToAddress('ethereum', to) as `0x${string}`,
				value: amount,
			};
			messages = [eth.ethTransferMessage(tx)];
			assemble = ([s]) => {
				const raw = eth.ethSignedTransaction(tx, s);
				return {
					raw,
					send: async () => {
						const hash = await data.ethBroadcast(this.e.sepoliaRpc, raw);
						// In a block but reverted: the coins did not move, and the network keeps the fee.
						if ((await data.ethSucceeded(this.e.sepoliaRpc, hash)) === false) throw new Rejected(hash);
						return hash;
					},
				};
			};
		} else {
			const inputs: btc.BtcInput[] = p.btc_inputs.slice(0, p.btc_input_count).map((i: { txid: number[]; vout: number; value: { toString(): string } }) => ({
				txid: Uint8Array.from(i.txid),
				vout: i.vout,
				value: BigInt(i.value.toString()),
			}));
			const pkh = btc.hash160(pk);
			const outputs = btc.btcOutputs(inputs, amount, BigInt(p.btc_fee.toString()), to, btc.p2wpkhScript(pkh));
			messages = inputs.map((_, i) => btc.btcPreimage(inputs, outputs, i, pkh));
			assemble = (sigs) => {
				const { hex } = btc.btcSignedTransaction(inputs, outputs, sigs, pk);
				return { raw: hex, send: () => data.btcBroadcast(this.e.mempoolApi, hex) };
			};
		}

		// Every message must be the one its voucher names.
		const signatures: Uint8Array[] = [];
		for (const [i, voucher] of vouchers.entries()) {
			const v = await accountData(this.connection, voucher);
			if (!v) throw new Error('The voucher is missing');
			const digest = v.subarray(SIGNATURE_VOUCHER_DIGEST_OFFSET, SIGNATURE_VOUCHER_DIGEST_OFFSET + 32);
			if (!Buffer.from(keccak_256(messages[i])).equals(digest)) {
				throw new Error('The rebuilt payment does not match what the rules program approved');
			}
			signatures.push(await signWithVoucher(ika, chain, dWallet, voucher, messages[i]));
		}
		return assemble(signatures).send();
	}

	private async pickUtxos(address: string, needed: bigint): Promise<btc.BtcInput[]> {
		const utxos = (await data.btcUtxos(this.e.mempoolApi, address)).sort((a, b) => b.value - a.value);
		const picked: btc.BtcInput[] = [];
		let total = 0n;
		for (const u of utxos) {
			if (picked.length === 4 || total >= needed) break;
			picked.push({ txid: btc.txidToInternal(u.txid), vout: u.vout, value: BigInt(u.value) });
			total += BigInt(u.value);
		}
		if (total < needed) throw new Error('Not enough bitcoin in the wallet (or in its four largest coins)');
		return picked;
	}
}

export function hasDeployment(): boolean {
	return existsSync(paths.deployment);
}

function shorten(address: string): string {
	return address.length > 14 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}
