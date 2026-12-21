import { defineConfig } from 'vite'

// Keep the local review page and its assets out of the application build.
export default defineConfig({
  build: {
    outDir: 'dist-tesla',
    copyPublicDir: false,
    rolldownOptions: {
      input: 'tesla.html',
      output: { codeSplitting: false, entryFileNames: 'inspect.js' },
    },
  },
})
