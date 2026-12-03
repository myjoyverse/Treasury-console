/**
 * One setup script, safe to run again at any time.
 *
 *   npm run setup               build, deploy, and create the two wallets
 *   npm run setup -- --fresh    forget the wallets and organization, start over
 *
 * Each step checks what already exists and skips it. When the ika devnet
 * pre-alpha is wiped, the saved wallets disappear from the network; this
 * script notices, forgets them, and makes new ones (you then create a new
 * organization in the console).
 *
 * Devnet and test networks only. Keys are written to keys/ and state/, which
 * git ignores.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, resolve } from 'node:path';

import { bitcoin as btc, ethereum as eth, program as P, solana as sol } from '@treasury/core';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from '@solana/web3.js';

import {
	assertTestNetworks,
	type Deployment,
	env,
	paths,
	readDeployment,
	readKeypair,
	ROOT,
	writeJson,
	writeKeypair,
} from '../apps/server/src/config.ts';
import { connectIka, createDWallet, dWalletFromJson, dWalletToJson, prepareUser } from '../apps/server/src/ika.ts';
import { send } from '../apps/server/src/solana.ts';

const fresh = process.argv.includes('--fresh');

// Test networks are flaky at times. Every step is saved, so a re-run continues.
process.on('uncaughtException', (err) => {
	console.error(`\n✗ ${err.message.split('\n')[0]}\n\nRun \`npm run setup\` again: it continues where it stopped.`);
	process.exit(1);
});
const step = (text: string) => console.log(`\n▸ ${text}`);
const ok = (text: string) => console.log(`  ✓ ${text}`);

// ── 0. Settings file ──

const ENV_EXAMPLE = resolve(ROOT, '.env.example');
if (!existsSync(paths.envFile)) {
	copyFileSync(ENV_EXAMPLE, paths.envFile);
	ok('Created .env from .env.example');
}
const e = env();
assertTestNetworks(e);
const connection = new Connection(e.solanaRpc, 'confirmed');

// ── 1. Keys ──

step('Keys (kept in keys/, never committed)');
mkdirSync(resolve(ROOT, 'keys'), { recursive: true });
if (!existsSync(paths.feePayer)) writeKeypair(paths.feePayer, Keypair.generate());
const feePayer = readKeypair(paths.feePayer);
ok(`Backend account: ${feePayer.publicKey.toBase58()}`);
if (!existsSync(paths.rootSeed)) writeFileSync(paths.rootSeed, randomBytes(32).toString('hex'), { mode: 0o600 });
ok('ika test seed ready');
mkdirSync(resolve(ROOT, 'target/deploy'), { recursive: true });
if (!existsSync(paths.programKeypair)) writeKeypair(paths.programKeypair, Keypair.generate());
const programId = readKeypair(paths.programKeypair).publicKey;
ok(`Rules program address: ${programId.toBase58()}`);

// ── 2. Devnet SOL for fees ──

step('Devnet SOL for fees');
let balance = await connection.getBalance(feePayer.publicKey);
const programDeployed = (await connection.getAccountInfo(programId))?.executable === true;
const needed = (programDeployed ? 3 : 6) * LAMPORTS_PER_SOL;
if (balance < needed) {
	try {
		const sig = await connection.requestAirdrop(feePayer.publicKey, 2 * LAMPORTS_PER_SOL);
		await connection.confirmTransaction(sig, 'confirmed');
		balance = await connection.getBalance(feePayer.publicKey);
	} catch {
		// The public devnet faucet is often rate-limited.
	}
}
if (balance < needed) {
	console.log(
		`\n  The backend account needs at least ${needed / LAMPORTS_PER_SOL} devnet SOL and has ${balance / LAMPORTS_PER_SOL}.` +
			`\n  Get free devnet SOL at https://faucet.solana.com for:\n\n    ${feePayer.publicKey.toBase58()}\n\n  Then run \`npm run setup\` again.`,
	);
	process.exit(1);
}
ok(`${balance / LAMPORTS_PER_SOL} devnet SOL`);

// ── 3. Build and deploy the rules program ──

step('Rules program');
const solanaBin = resolve(homedir(), '.local/share/solana/install/active_release/bin');
const toolEnv = { ...process.env, PATH: `${solanaBin}${delimiter}${process.env.PATH}` };
const run = (cmd: string, args: string[]) => {
	const r = spawnSync(cmd, args, { cwd: ROOT, env: toolEnv, stdio: 'inherit' });
	if (r.error || r.status !== 0) {
		throw new Error(
			`\`${cmd} ${args.join(' ')}\` failed. Rebuilding the program needs Rust and the Solana CLI: see the README.`,
		);
	}
};
if (!process.argv.includes('--skip-build')) {
	run('cargo', [
		'build-sbf',
		'--tools-version',
		'v1.54',
		'--arch',
		'v3',
		'--manifest-path',
		'programs/treasury-rules/Cargo.toml',
		'--',
		'--features',
		'devnet-pre-alpha',
	]);
}
const programHash = createHash('sha256').update(readFileSync(paths.programSo)).digest('hex');
const previous = readDeployment();
if (programDeployed && previous?.programId === programId.toBase58() && previous.programHash === programHash) {
	ok('Already deployed and up to date');
} else {
	console.log(programDeployed ? '  Upgrading the deployed program…' : '  Deploying (this takes a minute or two)…');
	// --use-rpc: many networks block the faster QUIC path.
	run('solana', [
		'program',
		'deploy',
		'--use-rpc',
		'--url',
		e.solanaRpc,
		'--keypair',
		paths.feePayer,
		'--program-id',
		paths.programKeypair,
		paths.programSo,
	]);
	ok('Deployed');
	// Record it now, so a later step failing does not cause a second upload.
	if (previous) writeJson(paths.deployment, { ...previous, programId: programId.toBase58(), programHash });
}

// ── 4. The deployment record, and pre-alpha wipes ──

let deployment: Deployment = previous ?? {
	programId: programId.toBase58(),
	programHash,
	ikaProgramId: e.ikaProgramId.toBase58(),
	ika: { registered: [], deposit: false },
	dwallets: {},
	orgKey: null,
};
deployment.programId = programId.toBase58();
deployment.programHash = programHash;

async function orgStillReadable(orgKey: string): Promise<boolean> {
	const info = await connection.getAccountInfo(P.orgAddress(programId, new PublicKey(orgKey)));
	if (!info) return false;
	try {
		P.decodeOrg(info.data);
		return true;
	} catch {
		return false;
	}
}

/** Start the wallets and organization over. After an ika reset, also register again. */
const forget = (why: string, ikaReset = false) => {
	console.log(`  ${why} Starting the wallets and organization over.`);
	deployment = {
		...deployment,
		ikaProgramId: e.ikaProgramId.toBase58(),
		ika: ikaReset ? { registered: [], deposit: false } : deployment.ika,
		dwallets: {},
		orgKey: null,
	};
};
if (fresh) forget('--fresh:');
else if (deployment.ikaProgramId !== e.ikaProgramId.toBase58()) forget('The ika program address changed.', true);
else if (deployment.orgKey && !(await orgStillReadable(deployment.orgKey))) {
	// The organization was stored by an older version of the rules program.
	// Its wallets now belong to the program, so new wallets go with a new one.
	forget('The organization was made by an older version of the rules program.');
}
else {
	for (const info of Object.values(deployment.dwallets)) {
		if (info && !(await connection.getAccountInfo(new PublicKey(info.address)))) {
			forget('A saved wallet is gone from the ika network (the pre-alpha was probably reset).', true);
			break;
		}
	}
}
const save = () => writeJson(paths.deployment, deployment);
save();

// ── 5. ika: register, and create the two wallets ──

step('Wallets on the ika network');
const rootSeed = Uint8Array.from(Buffer.from(readFileSync(paths.rootSeed, 'utf8').trim(), 'hex'));
// The first request after a long deploy sometimes fails: try a few times.
const ika = await (async () => {
	for (let attempt = 1; ; attempt++) {
		try {
			return await connectIka(connection, e.ikaProgramId, e.ikaGrpc, rootSeed);
		} catch (err) {
			if (attempt === 3 || !String(err).includes('fetch failed')) throw err;
			await new Promise((r) => setTimeout(r, 3000));
		}
	}
})();
try {
	await prepareUser(ika, connection, feePayer, deployment.ika, save);
	ok('Registered with the ika network');
	for (const curve of ['ED25519', 'SECP256K1'] as const) {
		if (deployment.dwallets[curve]) {
			ok(`${curve === 'ED25519' ? 'Solana' : 'Ethereum and Bitcoin'} wallet already exists`);
			continue;
		}
		console.log(`  Creating the ${curve === 'ED25519' ? 'Solana' : 'Ethereum and Bitcoin'} wallet (about a minute)…`);
		const { dWallet, address } = await createDWallet(ika, connection, feePayer, curve);
		writeFileSync(paths.dwallet(curve), dWalletToJson(dWallet), { mode: 0o600 });
		deployment.dwallets[curve] = { address: address.toBase58(), handedOver: false };
		save();
		ok('Created');
	}
} finally {
	ika.close();
}

// ── 6. A little devnet SOL in the treasury, so a first payment works ──

const edKey = Uint8Array.from(dWalletFromJson(readFileSync(paths.dwallet('ED25519'), 'utf8')).publicKey);
const k1Key = Uint8Array.from(dWalletFromJson(readFileSync(paths.dwallet('SECP256K1'), 'utf8')).publicKey);
const solTreasury = new PublicKey(sol.solanaAddress(edKey));
if ((await connection.getBalance(solTreasury)) < 0.05 * LAMPORTS_PER_SOL) {
	step('Putting 0.5 devnet SOL in the treasury');
	await send(connection, feePayer, [
		SystemProgram.transfer({ fromPubkey: feePayer.publicKey, toPubkey: solTreasury, lamports: 0.5 * LAMPORTS_PER_SOL }),
	]);
	ok('Done');
}

// ── Done ──

console.log(`
Setup is complete.

The treasury's addresses (test networks):
  Solana devnet      ${sol.solanaAddress(edKey)}
  Ethereum Sepolia   ${eth.ethereumAddress(k1Key)}
  Bitcoin testnet4   ${btc.bitcoinAddress(k1Key)}

To test Ethereum and Bitcoin payments, send test coins to those addresses
from a faucet (links in the README).

Next: npm run dev, then open http://localhost:5173
${deployment.orgKey ? '' : 'The console will ask you to create your organization.\n'}`);

// The gRPC client can keep handles open; leave explicitly.
process.exit(0);
