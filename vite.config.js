import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';

// Single version number: package.json (also used by tauri.conf.json).
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

// The UI files (index.html, main.js, styles.css) live in /src
export default defineConfig({
  root: 'src',
  clearScreen: false,
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  server: {
    port: 1420,
    strictPort: true,
  },
  // Never 'TAURI_': it would also expose TAURI_SIGNING_PRIVATE_KEY (and its
  // password) to the frontend bundle.
  envPrefix: ['VITE_', 'TAURI_ENV_'],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    target: process.env.TAURI_ENV_PLATFORM == 'windows' ? 'chrome105' : 'safari13',
    minify: !process.env.TAURI_ENV_DEBUG ? 'esbuild' : false,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
    // The 3D scene chunk (view3d-scene.js, loaded on demand) is mostly
    // Three.js itself (~570 kB): it can't be split further.
    chunkSizeWarningLimit: 600,
  },
});
