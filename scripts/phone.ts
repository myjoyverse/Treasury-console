/**
 * Give the phone a way in: an https address for the console. Passkeys only
 * work over https, and a passkey belongs to the address it was created on.
 *
 *   npm run phone      (keep it running next to `npm run dev`)
 *
 * Permanent address (recommended): set PHONE_URL and NGROK_AUTHTOKEN in .env
 * (see the README). The address stays the same across restarts, so passkeys
 * keep working. Needs `ngrok`.
 *
 * Otherwise: a temporary address through a Cloudflare quick tunnel. It changes
 * each time this starts, and members then create their passkey again from the
 * People page. Needs `cloudflared`.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { loadEnv, paths } from '../apps/server/src/config.ts';

const LOCAL = 'http://localhost:5173';

loadEnv();
const phoneUrl = process.env.PHONE_URL?.trim().replace(/\/+$/, '') || null;
const token = process.env.NGROK_AUTHTOKEN?.trim() || null;

if (phoneUrl && !token) fail('PHONE_URL is set in .env but NGROK_AUTHTOKEN is not. Add your ngrok token (see the README).');
if (token && !phoneUrl) fail('NGROK_AUTHTOKEN is set in .env but PHONE_URL is not. Add your ngrok address (see the README).');
if (phoneUrl && !/^https:\/\/[a-z0-9.-]+$/i.test(phoneUrl)) {
	fail(`PHONE_URL in .env should look like https://your-name.ngrok-free.app, not ${phoneUrl}`);
}

function fail(text: string): never {
	console.error(`\n${text}\n`);
	process.exit(1);
}

function announce(url: string, permanent: boolean) {
	mkdirSync(dirname(paths.phoneUrl), { recursive: true });
	writeFileSync(paths.phoneUrl, JSON.stringify({ url, permanent }));
	console.log(
		`\nPhone address: ${url}\n` +
			(permanent
				? 'This address is permanent: passkeys keep working after a restart.\n'
				: 'This address is temporary: after a restart, phones need setting up again.\n' +
					'The README explains how to get a permanent one.\n') +
			'The People page now shows a code to scan for each member. Keep this running.\n',
	);
}

const permanent = phoneUrl !== null;
const child = permanent
	? spawn('ngrok', ['http', LOCAL, '--url', phoneUrl, '--log', 'stdout', '--log-format', 'json'], {
			stdio: ['ignore', 'pipe', 'pipe'],
			// The token goes to ngrok through its environment, never on the command line.
			env: { ...process.env, NGROK_AUTHTOKEN: token! },
		})
	: spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', LOCAL], { stdio: ['ignore', 'pipe', 'pipe'] });

child.on('error', () => {
	fail(
		permanent
			? 'ngrok is not installed. On a Mac: brew install ngrok. Other systems: see the README.'
			: 'cloudflared is not installed. On a Mac: brew install cloudflared. Other systems: see the README.',
	);
});

let found = false;
let problem = '';
const watch = (chunk: Buffer) => {
	const text = chunk.toString();
	if (!permanent) {
		const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
		if (m && !found) {
			found = true;
			announce(m[0], false);
		}
		return;
	}
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		let entry: { lvl?: string; msg?: string; url?: string; err?: string } | null = null;
		try {
			entry = JSON.parse(line);
		} catch {
			problem = line.trim(); // ngrok prints fatal errors as plain text
			continue;
		}
		if (entry?.msg === 'started tunnel' && entry.url && !found) {
			found = true;
			announce(entry.url.replace(/\/+$/, ''), true);
		} else if (entry?.err && entry.err !== '<nil>' && (entry.lvl === 'eror' || entry.lvl === 'crit')) {
			problem = entry.err;
		}
	}
};
child.stdout.on('data', watch);
child.stderr.on('data', watch);

let stopping = false;
const stop = () => {
	stopping = true;
	rmSync(paths.phoneUrl, { force: true });
	child.kill();
	process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
child.on('exit', () => {
	rmSync(paths.phoneUrl, { force: true });
	if (stopping) process.exit(0);
	if (permanent) {
		console.error(`\nngrok stopped${problem ? `: ${problem}` : '.'}`);
		console.error(
			'Check NGROK_AUTHTOKEN and PHONE_URL in .env (PHONE_URL is the address under Domains on your ngrok dashboard),\n' +
				'and that no other ngrok is running with this account.',
		);
	}
	process.exit(1);
});
