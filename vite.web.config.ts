// Builds Locus for a browser (web/dist), served by Cloudflare Pages beside web/functions.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { anyBrowserPdf, libraryFixes } from './vite.fixes';

export default defineConfig({
  root: 'src/web',
  base: '/',
  publicDir: '../../web/public',
  plugins: [react(), libraryFixes()],
  resolve: { alias: anyBrowserPdf },
  build: {
    outDir: '../../web/dist',
    emptyOutDir: true,
    // Browsers from the last couple of years, Safari included.
    target: ['safari17', 'chrome120', 'edge120', 'firefox121'],
    chunkSizeWarningLimit: 4000,
  },
});
