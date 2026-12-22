import { readFileSync } from 'node:fs'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const manualChunks = (id: string) => {
  if (!id.includes('node_modules')) return undefined
  if (id.includes('/react/') || id.includes('/react-dom/')) return 'react'
  if (id.includes('/@tanstack/react-query/')) return 'query'
  if (id.includes('/@turf/')) return 'turf'
  if (id.includes('/@mkkellogg/gaussian-splats-3d/')) return 'splats'
  if (id.includes('/three/')) return 'three'
  return undefined
}

// Reproduce the pre-v3.3 loaded-module denominator without overwriting the CI report.
const loadedOnly = process.env.COVERAGE_LOADED_ONLY === '1'

const browserHookTests = [
  'src/features/splat/useViewerCoords.test.ts',
  'src/features/map/hooks/useSlopeOverlay.test.ts',
]

// public/sw.js is copied verbatim and can't read the build manifest, so the
// version is handed to it on its registration URL (#588).
const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: { __APP_VERSION__: JSON.stringify(version) },
  build: {
    rollupOptions: {
      output: {
        manualChunks,
      },
    },
  },
  test: {
    coverage: {
      provider: 'v8',
      include: loadedOnly ? undefined : ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.*', 'src/**/*.d.ts', 'src/test/**', 'src/types/api.generated.ts'],
      reportsDirectory: loadedOnly ? '../coverage/frontend-loaded' : '../coverage/frontend',
      reporter: ['text-summary', 'json', 'html', 'cobertura'],
    },
    projects: [
      { extends: true, test: { name: 'unit', environment: 'node', globals: true, include: ['src/**/*.test.ts'], exclude: browserHookTests } },
      { extends: true, test: { name: 'component', environment: 'jsdom', globals: true, include: ['src/**/*.test.tsx', ...browserHookTests] } },
    ],
  },
})
