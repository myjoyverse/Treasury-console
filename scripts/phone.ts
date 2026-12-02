/**
 * Give the phone a way in: a temporary https address for the console,
 * through a Cloudflare quick tunnel. Passkeys only work over https.
 *
 *   npm run phone      (keep it running next to `npm run dev`)
 *
 * Needs `cloudflared` (macOS: brew install cloudflared). The address changes
 * each time this starts, and a passkey belongs to one address: after a
 * restart, members create their passkey again from the People page.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { paths } from '../apps/server/src/config.ts';

const child = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', 'http://localhost:5173'], {
	stdio: ['ignore', 'pipe', 'pipe'],
});
child.on('error', () => {
	console.error('cloudflared is not installed. On a Mac: brew install cloudflared. Other systems: see the README.');
	process.exit(1);
});

let found = false;
const watch = (chunk: Buffer) => {
	const m = chunk.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
	if (m && !found) {
		found = true;
		mkdirSync(dirname(paths.phoneUrl), { recursive: true });
		writeFileSync(paths.phoneUrl, m[0]);
		console.log(`\nPhone address: ${m[0]}\nThe People page now shows a code to scan for each member. Keep this running.\n`);
	}
};
child.stdout.on('data', watch);
child.stderr.on('data', watch);

const stop = () => {
	rmSync(paths.phoneUrl, { force: true });
	child.kill();
	process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
child.on('exit', () => {
	rmSync(paths.phoneUrl, { force: true });
	process.exit(1);
});
