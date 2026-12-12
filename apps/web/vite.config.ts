import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const apiTarget = process.env.API_PORT
  ? `http://127.0.0.1:${process.env.API_PORT}`
  : 'http://127.0.0.1:3000';
const proxy = { '/api': apiTarget };

export default defineConfig({
  plugins: [react()],
  resolve: { conditions: ['source', 'module', 'browser', 'development|production'] },
  server: { proxy },
  preview: { proxy },
});
