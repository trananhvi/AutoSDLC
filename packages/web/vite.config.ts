import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const API = process.env.AUTOSDLC_API ?? 'http://localhost:4319';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5319,
    // In dev the dashboard runs on its own port; proxying keeps the client
    // code identical to production, where the orchestrator serves both.
    proxy: {
      '/api': { target: API, changeOrigin: true, ws: false },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
