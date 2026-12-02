import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [react()],
	define: { global: 'globalThis' },
	server: {
		port: 5173,
		// The phone reaches the console through a temporary https tunnel (see `npm run phone`).
		allowedHosts: ['.trycloudflare.com'],
		proxy: { '/api': 'http://127.0.0.1:8787' },
	},
});
