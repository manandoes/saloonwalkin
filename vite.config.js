import { defineConfig } from 'vite';

export default defineConfig({
  root: process.cwd(),
  server: {
    fs: { allow: [process.cwd()] },
  },
  build: {
    outDir: 'dist',
  },
});
