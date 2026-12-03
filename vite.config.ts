import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import cssInjectedByJsPlugin from 'vite-plugin-css-injected-by-js'

export default defineConfig({
  plugins: [react(), tailwindcss(), cssInjectedByJsPlugin()],
  server: {
    // RATC-005/RATC-010: only the widget entry and its sources may be served by
    // the dev/preview server — never an arbitrary path outside the project.
    fs: {
      strict: true,
      allow: ['index.html', 'src'],
    },
  },
  build: {
    rollupOptions: {
      input: 'src/main.tsx',
      output: {
        format: 'iife',
        inlineDynamicImports: true,
        entryFileNames: 'widget.js',
        assetFileNames: 'widget.[ext]',
      },
    },
  },
})
