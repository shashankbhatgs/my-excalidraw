import { cpSync } from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';

const root = import.meta.dirname;

export default defineConfig({
  root,
  define: { 'process.env.IS_PREACT': '"false"' },
  build: { target: 'es2022', chunkSizeWarningLimit: 5000 },
  plugins: [
    {
      name: 'copy-excalidraw-fonts',
      closeBundle() {
        cpSync(
          path.join(root, '../node_modules/@excalidraw/excalidraw/dist/prod/fonts'),
          path.join(root, 'dist/fonts'),
          { recursive: true },
        );
      },
    },
  ],
});
