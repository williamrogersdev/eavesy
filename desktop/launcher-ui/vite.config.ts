import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { platformWords } from './platform-words';

const dir = path.dirname(fileURLToPath(import.meta.url));

const nm = (pkg: string) => path.resolve(dir, 'node_modules', pkg);
const sharedDeps = ['react', 'react-dom', 'lucide-react', 'clsx', 'tailwind-merge', '@radix-ui/react-dialog', '@radix-ui/react-dropdown-menu'];
const depAliases = Object.fromEntries(sharedDeps.map((p) => [p, nm(p)]));

// The app is built on the system it is for; EAVESY_PLATFORM previews another one's.
const linux = (process.env.EAVESY_PLATFORM ?? process.platform) === 'linux';

export default defineConfig({
  define: { __EAVESY_LINUX__: JSON.stringify(linux) },
  plugins: [platformWords(linux), react(), tailwindcss()],
  base: './',
  resolve: {
    dedupe: sharedDeps,
    alias: {
      ...depAliases,
      '@/lib/next-compat/navigation': path.resolve(
        dir,
        'src/shims/next-navigation.ts',
      ),
      '@': path.resolve(dir, '../../web/src'),
    },
  },
  build: {
    // Match the browser floor in web/vite.config.ts.
    target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14'],
    outDir: path.resolve(dir, '../src-tauri/frontend-shell'),
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        index: path.resolve(dir, 'index.html'),
        hud: path.resolve(dir, 'hud.html'),
        marker: path.resolve(dir, 'marker.html'),
        settings: path.resolve(dir, 'settings.html'),
        agents: path.resolve(dir, 'agents.html'),
        meeting: path.resolve(dir, 'meeting.html'),
        clipboard: path.resolve(dir, 'clipboard.html'),
        overview: path.resolve(dir, 'overview.html'),
        spotlight: path.resolve(dir, 'spotlight.html'),
      },
    },
  },
  // Tauri's dev URL is 1420. A preview started beside another one is handed its own port in PORT.
  server: { port: Number(process.env.PORT) || 1420, strictPort: true },
  clearScreen: false,
});
