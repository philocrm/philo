import react from '@vitejs/plugin-react'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'

/**
 * The SDK is consumed from source, so a change to it shows up here without a
 * build step in between — the `source` export condition, spelled as an alias
 * because Vite's condition list is all-or-nothing.
 */
export const SDK_SOURCE = fileURLToPath(new URL('../../packages/sdk/src/index.ts', import.meta.url))

const SERVICE_WORKER_SOURCE = fileURLToPath(new URL('./src/sw.js', import.meta.url))
const INDEX_HTML = fileURLToPath(new URL('./index.html', import.meta.url))

/** Placeholders src/sw.js carries until the plugin below fills them in. */
const BUILD_TOKEN = '__PHILO_BUILD__'
const PRECACHE_TOKEN = '__PHILO_PRECACHE__'

/**
 * Emits src/sw.js at /sw.js — a stable URL, so it cannot be a hashed bundle
 * entry — with two things stamped in: the list of files that make up this
 * build's app shell, and a hash of that build to name its cache after. Nothing
 * in the worker is bundled or transpiled; it ships as written, which is the
 * point of keeping it small enough to read.
 *
 * The same hash goes into index.html, as the build a page was loaded from, and
 * into /build.json, as the build being served now; src/update.ts compares them.
 */
export interface ServiceWorkerSources {
  /** The worker text to stamp and emit. */
  worker: string
  /** Carries no content hash of its own, so its source goes into the build hash. */
  html: string
}

export function serviceWorker(
  sources: ServiceWorkerSources = { worker: SERVICE_WORKER_SOURCE, html: INDEX_HTML },
): Plugin {
  let build: string | undefined
  return {
    name: 'philo:service-worker',
    apply: 'build',
    async generateBundle(_options, bundle) {
      const source = await readFile(sources.worker, 'utf8')
      // Shipping every deploy under one cache name is exactly the bug a
      // versioned cache exists to prevent, so a rename fails the build.
      for (const token of [BUILD_TOKEN, PRECACHE_TOKEN]) {
        if (!source.includes(token)) {
          this.error(`${sources.worker} no longer contains ${token}`)
        }
      }

      // The shell is index.html plus the hashed files it pulls in. index.html
      // itself is emitted after this hook runs, so it goes in as '/' — the URL
      // the server answers with it — rather than by filename.
      const precache = [
        '/',
        ...Object.keys(bundle)
          .filter((name) => name.startsWith('assets/'))
          .toSorted()
          .map((name) => `/${name}`),
      ]

      // Asset filenames are content-hashed, so this changes whenever app code
      // does. index.html carries no hash of its own and is not in the bundle
      // yet, so its source is folded in by hand; so is the worker's, to cover
      // an edit that touches nothing else.
      build = createHash('sha256')
        .update(source)
        .update(await readFile(sources.html, 'utf8'))
        .update(precache.join('\n'))
        .digest('hex')
        .slice(0, 12)

      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: source
          .replaceAll(BUILD_TOKEN, build)
          .replaceAll(PRECACHE_TOKEN, JSON.stringify(precache)),
      })
      this.emitFile({ type: 'asset', fileName: 'build.json', source: `${JSON.stringify({ build })}\n` })
    },
    transformIndexHtml: {
      // Vite runs this as it emits index.html, after the hook above.
      order: 'post',
      handler() {
        if (build === undefined) throw new Error('index.html was emitted before its build was named')
        return [{ tag: 'meta', attrs: { name: 'philo-build', content: build }, injectTo: 'head' }]
      },
    },
  }
}

// Builds to dist/, which apps/standalone serves — or any static host, with
// VITE_PHILO_API_URL pointing at the server.
export default defineConfig({
  plugins: [react(), serviceWorker()],
  resolve: { alias: { '@philo/sdk': SDK_SOURCE } },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    proxy: {
      '/api': 'http://localhost:3000',
      '/version': 'http://localhost:3000',
      // The built-in IdP's discovery, dialogs and token endpoints.
      '/oauth': 'http://localhost:3000',
      '/.well-known': 'http://localhost:3000',
    },
  },
})
