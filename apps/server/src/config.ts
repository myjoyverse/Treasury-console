/**
 * Configuration and the files the backend keeps between runs. Everything
 * secret lives in `keys/` and `state/`, which git ignores.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Keypair, PublicKey } from '@solana/web3.js';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const KEYS_DIR = resolve(ROOT, 'keys');
export const STATE_DIR = resolve(ROOT, 'state');

export const paths = {
	feePayer: resolve(KEYS_DIR, 'fee-payer.json'),
	rootSeed: resolve(KEYS_DIR, 'ika-root-seed.hex'),
	programKeypair: resolve(ROOT, 'target/deploy/treasury_rules-keypair.json'),
	programSo: resolve(ROOT, 'target/deploy/treasury_rules.so'),
	deployment: resolve(STATE_DIR, 'deployment.json'),
	dwallet: (curve: string) => resolve(STATE_DIR, `dwallet-${curve.toLowerCase()}.json`),
	sent: resolve(STATE_DIR, 'sent.json'),
	passkeys: resolve(STATE_DIR, 'pending-passkeys.json'),
	/** The https address the phone uses, and whether it is permanent: written by `npm run phone`. */
	phoneUrl: resolve(STATE_DIR, 'phone.json'),
	envFile: resolve(ROOT, '.env'),
};

/** Read `.env` into process.env, without overriding what is already set. */
export function loadEnv(): void {
	if (!existsSync(paths.envFile)) return;
	for (const line of readFileSync(paths.envFile, 'utf8').split('\n')) {
		const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
		if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^"|"$/g, '');
	}
}

export function env() {
	loadEnv();
	return {
		solanaRpc: process.env.SOLANA_RPC_URL ?? 'https://api.devnet.solana.com',
		ikaGrpc: process.env.IKA_GRPC_WEB_URL ?? 'https://solana-alpha-dev-1.ika-network.net',
		ikaProgramId: new PublicKey(process.env.IKA_PROGRAM_ID ?? '8siGnE3tCZbu4LTuX8QoBPErvWeGBF4pRSJDnaGdHyQv'),
		sepoliaRpc: process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com',
		mempoolApi: process.env.MEMPOOL_API_URL ?? 'https://mempool.space/testnet4/api',
		port: Number(process.env.PORT ?? 8787),
		pythPriceService: process.env.PYTH_PRICE_SERVICE_URL ?? 'https://hermes.pyth.network',
		/** Optional. With it, the console fetches a newer price when the one on devnet is old. */
		pythApiKey: process.env.PYTH_API_KEY || undefined,
	};
}

/** Refuse anything that looks like a mainnet endpoint. Devnet and test networks only. */
export function assertTestNetworks(e: ReturnType<typeof env>): void {
	const bad = [
		[e.solanaRpc, /mainnet/i],
		[e.sepoliaRpc, /mainnet|eth-rpc\.|ethereum-rpc\.publicnode/i],
		[e.mempoolApi, /^https:\/\/mempool\.space\/api/i],
	] as const;
	for (const [url, re] of bad) {
		if (re.test(url)) throw new Error(`Refusing to run against what looks like a mainnet endpoint: ${url}`);
	}
	if (!/devnet|localhost|127\.0\.0\.1/.test(e.solanaRpc)) {
		throw new Error(`SOLANA_RPC_URL must be a devnet endpoint: ${e.solanaRpc}`);
	}
}

export function readKeypair(path: string): Keypair {
	return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8'))));
}

export function writeKeypair(path: string, keypair: Keypair): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(Array.from(keypair.secretKey)), { mode: 0o600 });
}

export function readJson<T>(path: string, fallback: T): T {
	return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : fallback;
}

export function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** What setup created, and what the console created since. */
export interface Deployment {
	programId: string;
	/** sha256 of the deployed program file, so setup knows when to upgrade it. */
	programHash: string;
	ikaProgramId: string;
	/** Setup steps already done, so a re-run continues. */
	ika: { registered: string[]; deposit: boolean };
	dwallets: Partial<Record<'ED25519' | 'SECP256K1', { address: string; handedOver: boolean }>>;
	/** Set when the console creates the organization. */
	orgKey: string | null;
}

export function readDeployment(): Deployment | null {
	return readJson<Deployment | null>(paths.deployment, null);
}
