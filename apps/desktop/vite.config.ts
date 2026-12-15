import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // the Tauri shell points at this exact port
  // src-tauri/target is huge and locked by cargo while it builds
  server: { port: 1420, strictPort: true, watch: { ignored: ['**/src-tauri/**'] } },
  clearScreen: false,
  build: {
    target: 'es2023',
    // Keep the UI runtime cacheable across changes to the screens.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react', test: /node_modules[\\/]react(-dom)?[\\/]/, priority: 2 },
            { name: 'base-ui', test: /node_modules[\\/]@base-ui[\\/]/, priority: 1 },
          ],
        },
      },
    },
  },
});
