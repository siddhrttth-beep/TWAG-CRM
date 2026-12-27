import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  build: { assetsInlineLimit: 0, rollupOptions: { input: { main: 'index.html', chat: 'chat.html', book: 'book.html' } } },
  server: { proxy: { '/api': 'http://localhost:8080', '/public': 'http://localhost:8080', '/gateway': 'http://localhost:8080' } },
});
