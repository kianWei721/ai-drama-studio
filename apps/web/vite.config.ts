import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const apiTarget = process.env.API_PORT
  ? `http://127.0.0.1:${process.env.API_PORT}`
  : 'http://127.0.0.1:3000';
// 保留浏览器访问的主机和端口，供 API 核对同源写请求。
const proxy = { '/api': { target: apiTarget, changeOrigin: false } };

export default defineConfig({
  plugins: [react()],
  resolve: { conditions: ['source', 'module', 'browser', 'development|production'] },
  server: { proxy },
  preview: { proxy },
});
