import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The API runs separately (services/api). In development Vite proxies /api so the
// session cookie is first-party and SameSite=Lax applies.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: { '/api': { target: 'http://localhost:4000', changeOrigin: false } },
  },
});
