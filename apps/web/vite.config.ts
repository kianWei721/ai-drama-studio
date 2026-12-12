import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const proxy = { '/api': `http://127.0.0.1:${process.env.API_PORT ?? 3000}` };

export default defineConfig({
  plugins: [react()],
  resolve: { conditions: ['source', 'module', 'browser', 'development|production'] },
  server: { proxy },
  preview: { proxy },
});
