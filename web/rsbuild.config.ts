import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { defineConfig, loadEnv } from '@rsbuild/core'
import { pluginReact } from '@rsbuild/plugin-react'
import { pluginTailwindcss } from '@rsbuild/plugin-tailwindcss'
import { tanstackRouter } from '@tanstack/router-plugin/rspack'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig(({ envMode }) => {
  const env = loadEnv({ mode: envMode, prefixes: ['VITE_'] })
  const serverUrl =
    process.env.VITE_REACT_APP_SERVER_URL ||
    env.rawPublicVars.VITE_REACT_APP_SERVER_URL ||
    'http://localhost:3000'

  const isProd = envMode === 'production'
  // The session-cookie guard only accepts the site's own origin. A browser on
  // localhost would otherwise get AUTH_ORIGIN_FORBIDDEN when it refreshes the
  // session through the dev proxy, so present the upstream origin to the API.
  const proxyHeaders = {
    Origin: serverUrl,
    Referer: `${serverUrl}/`,
  }
  // Production issues session cookies with `Secure`, and a browser drops those
  // on a plain-HTTP dev origin that is not localhost (e.g. the LAN address the
  // dev server also prints). Login then appears to succeed and bounce straight
  // back to /sign-in. Only the dev proxy strips the flag; the real deployment
  // keeps it.
  const stripSecureCookie = (proxyRes: {
    headers: Record<string, string | string[] | undefined>
  }) => {
    const raw = proxyRes.headers['set-cookie']
    if (!raw) return
    const lines = Array.isArray(raw) ? raw : [raw]
    proxyRes.headers['set-cookie'] = lines.map((line) =>
      line.replaceAll(/;\s*Secure/gi, '')
    )
  }
  const devProxy = Object.fromEntries(
    (['/api', '/v1', '/mj', '/pg'] as const).map((key) => [
      key,
      {
        target: serverUrl,
        changeOrigin: true,
        headers: proxyHeaders,
        on: { proxyRes: stripSecureCookie },
      },
    ])
  ) as Record<
    string,
    {
      target: string
      changeOrigin: boolean
      headers: Record<string, string>
      on: { proxyRes: (proxyRes: { headers: Record<string, unknown> }) => void }
    }
  >

  return {
    plugins: [pluginReact(), pluginTailwindcss({ optimize: false })],
    // Rsbuild 2: replaces deprecated `performance.chunkSplit` (RSPack 2 aligned)
    splitChunks: {
      preset: 'default',
      cacheGroups: {
        'vendor-react': {
          test: /node_modules[\\/](react|react-dom)[\\/]/,
          name: 'vendor-react',
          chunks: 'all',
          priority: 0,
          enforce: true,
        },
        'vendor-ui-primitives': {
          test: /node_modules[\\/](@base-ui|@radix-ui)[\\/]/,
          // Keep components used only by lazy routes out of the entry bundle,
          // but group them so opening a route doesn't fan out into tiny files.
          name: (_module, chunks) =>
            chunks.some((chunk) => chunk.canBeInitial())
              ? 'vendor-ui-primitives'
              : 'vendor-ui-primitives-async',
          chunks: 'all',
          priority: 0,
          enforce: true,
        },
        'vendor-tanstack': {
          test: /node_modules[\\/]@tanstack[\\/]/,
          name: (_module, chunks) =>
            chunks.some((chunk) => chunk.canBeInitial())
              ? 'vendor-tanstack'
              : 'vendor-tanstack-async',
          chunks: 'all',
          priority: 0,
          enforce: true,
        },
        // The calendar is only needed by dashboard and settings filters. Keep
        // it out of the shared vendor chunk loaded by the creator workbench.
        'vendor-date-picker': {
          test: /node_modules[\\/]react-day-picker[\\/]/,
          name: 'vendor-date-picker',
          chunks: 'all',
          priority: 0,
          enforce: true,
        },
      },
    },
    source: {
      entry: {
        index: './src/main.tsx',
      },
      define: {
        'import.meta.env.VITE_ANX_CREATOR_STUDIO': JSON.stringify(
          env.rawPublicVars.VITE_ANX_CREATOR_STUDIO ?? ''
        ),
        'import.meta.env.VITE_HOME_ANNOUNCEMENT_ID': JSON.stringify(
          env.rawPublicVars.VITE_HOME_ANNOUNCEMENT_ID ?? ''
        ),
      },
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    html: {
      template: './index.html',
      favicon: './public/favicon.ico',
    },
    server: {
      host: '0.0.0.0',
      strictPort: false,
      proxy: devProxy,
    },
    output: {
      // Production optimizations
      minify: isProd,
      target: 'web',
      distPath: {
        root: 'dist',
      },
      // Rely on Rsbuild default legalComments ("linked" → per-chunk *.LICENSE.txt) in all modes.
      // Do not set "none" in production: that strips minifier-preserved third-party notices and
      // extracted license files, which some distributions require for open-source compliance.
    },
    performance: {
      // Remove console in production
      removeConsole: isProd ? ['log'] : false,
      buildCache: false,
    },
    tools: {
      rspack: {
        plugins: [
          tanstackRouter({
            target: 'react',
            // Dev: avoid per-route async chunks (reduces white flash on navigation + faster HMR feedback).
            // Prod: keep route-based code splitting.
            autoCodeSplitting: isProd,
          }),
        ],
      },
    },
  }
})
