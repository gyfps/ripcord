import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web',
  base: './',
  build: { outDir: '../docs', emptyOutDir: false, target: 'es2022', chunkSizeWarningLimit: 20_000 },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@zama-fhe/sdk'] },
});
