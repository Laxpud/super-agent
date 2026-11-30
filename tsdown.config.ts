import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defineConfig } from 'tsdown'
// `?raw` imports a file as its text, as Vite and vitest do; tsdown refuses `.css` ids without @tsdown/css, so this loads them.
const raw = { name: 'raw',
  resolveId: (source: string, importer?: string) => source.endsWith('?raw') && importer ? resolve(dirname(importer), source) : undefined,
  load: (id: string) => id.endsWith('?raw') ? { code: `export default ${JSON.stringify(readFileSync(id.slice(0, -4), 'utf8'))}`, moduleType: 'js' as const }
    : undefined }
const buildId = process.env.AGENT_STUDIO_BUILD_ID ?? randomUUID()
if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(buildId)) throw new Error('Invalid AGENT_STUDIO_BUILD_ID')
const define = { __AGENT_STUDIO_BUILD_ID__: JSON.stringify(buildId) }
const clientModules = ['react', 'react/jsx-runtime', 'react-dom']
const clientOutput = (name: string) => ({ entryFileNames: 'client.js',
  banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(name)}, factory: (require) => {`,
  footer: 'return module.exports; } });', intro: 'var module = { exports: {} }; var exports = module.exports;' })
export default defineConfig([
  { entry: { index: 'src/index.ts', 'github-watch': 'src/sources/github.ts', 'feishu-watch': 'src/sources/feishu.ts',
    'managed-worker': 'src/managed-worker/index.ts', 'self-update-runner': 'src/studio/self-update-runner.ts',
    'studio-deploy': 'src/studio/deploy-cli.ts' }, outDir: 'lib', format: 'esm', fixedExtension: false, platform: 'node', target: 'es2024', dts: true, clean: true, define, deps: { neverBundle: [/^@deepseek-ai\//, 'zod', 'proper-lockfile', '@larksuiteoapi/node-sdk'] } },
  { entry: { client: 'src/client/index.tsx' }, outDir: 'lib', format: 'cjs', platform: 'browser', dts: false, clean: false, plugins: [raw],
    deps: { neverBundle: clientModules }, outputOptions: clientOutput('agent-studio') },
  { entry: { client: 'src/studio-web/index.tsx' }, outDir: 'studio-web/lib', format: 'cjs', platform: 'browser', dts: false,
    define, deps: { neverBundle: clientModules }, outputOptions: { ...clientOutput('agent-studio-web'),
      banner: `/* agent-studio-build:${buildId} */\n${clientOutput('agent-studio-web').banner}` } },
])
