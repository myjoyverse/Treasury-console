import '@fontsource-variable/public-sans';
import './styles.css';

import { Buffer } from 'buffer';
import { createRoot } from 'react-dom/client';

import { App } from './App.tsx';

// The Solana library expects Node's Buffer.
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer;

createRoot(document.getElementById('root')!).render(<App />);
