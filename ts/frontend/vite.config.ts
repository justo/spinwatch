import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  define: mode === 'development'
    ? { 'process.env.NODE_ENV': JSON.stringify('development') }
    : {},
  server: {
    proxy: {
      '/api':    'http://localhost:3000',
      '/ingest': 'http://localhost:3000',
    },
  },
  test: {
    environment: 'happy-dom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
  },
}))
