import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

import { defineConfig, loadEnv } from 'vite';

// A permanent phone address, if one is set in the project's .env (see the README).
const phoneUrl = loadEnv('', fileURLToPath(new URL('../..', import.meta.url)), '').PHONE_URL;
const phoneHost = phoneUrl ? new URL(phoneUrl).hostname : null;

export default defineConfig({
	plugins: [react()],
	define: { global: 'globalThis' },
	server: {
		port: 5173,
		// The phone reaches the console through an https tunnel (see `npm run phone`).
		allowedHosts: ['.trycloudflare.com', ...(phoneHost ? [phoneHost] : [])],
		proxy: { '/api': 'http://127.0.0.1:8787' },
	},
});
