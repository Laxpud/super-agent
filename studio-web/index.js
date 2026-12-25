// 在 companion manifest 下挂载 Studio Host，使 DSH 提供其 Web 视图而非原型面板。
// 加载 ../lib/managed-worker.js 前注册进程级幂等的运行时 peer 解析钩子，确保外部发布树直接共享当前 DSH 宿主的 @deepseek-ai/* 模块实例，
// 避免切换 Node 版本管理器或升级 Node 小版本后静态软链接断链。
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const STUDIO_RUNTIME_PEERS = new Set([
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-host-webserver',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/schemastery',
])
const HOOK_KEY = Symbol.for('agent-studio.runtime-peer-hook')
const dshName = '@deepseek-ai/dsh'

function within(parent, child) {
  const part = relative(parent, child)
  return !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`)
}

function packageNameOf(specifier) {
  if (typeof specifier !== 'string' || !specifier || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('#') || specifier.includes(':')) {
    return undefined
  }
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? (parts.length >= 2 ? `${parts[0]}/${parts[1]}` : undefined) : parts[0]
}

function inspectDshRoot(root) {
  const physical = realpathSync(root)
  const manifestPath = join(physical, 'package.json')
  if (!lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile()) return undefined
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!manifest || manifest.name !== dshName) return undefined
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.dsh
  if (typeof bin !== 'string') return undefined
  const target = resolve(physical, bin)
  if (!within(physical, target)) return undefined
  const script = realpathSync(target)
  if (!lstatSync(script).isFile() || !within(physical, script)) return undefined
  return { root: physical, script }
}

/** 仅在当前进程确认为 `@deepseek-ai/dsh` 宿主（经 `argv[1]` 或显式 `DSH_INSTALL_DIR` 校验）时返回锚点 URL。 */
function resolveLiveDshAnchor() {
  const argv1 = process.argv[1]
  if (typeof argv1 === 'string' && isAbsolute(argv1)) {
    try {
      const script = realpathSync(argv1)
      if (lstatSync(script).isFile()) {
        for (let parent = dirname(script); dirname(parent) !== parent; parent = dirname(parent)) {
          try {
            const install = inspectDshRoot(parent)
            if (install && install.script === script) return pathToFileURL(join(install.root, 'package.json')).href
          } catch { /* 非 DSH 包目录，继续向上查找。 */ }
        }
      }
    } catch { /* argv[1] 不可读取时继续回退到 DSH_INSTALL_DIR。 */ }
  }
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && isAbsolute(installDir)) {
    try {
      const install = inspectDshRoot(installDir)
      if (install) return pathToFileURL(join(install.root, 'package.json')).href
    } catch { return undefined }
  }
  return undefined
}

function registerStudioRuntimePeers() {
  const anchorUrl = resolveLiveDshAnchor()
  if (!anchorUrl || typeof registerHooks !== 'function') return
  // 同时登记逻辑路径（current/）与物理路径（releases/<id>/），覆盖 ESM 加载器规范化前后的 parentURL。
  const logicalRoot = new URL('../', import.meta.url).href.replace(/\/?$/u, '/')
  const physicalRoot = pathToFileURL(realpathSync(fileURLToPath(logicalRoot))).href.replace(/\/?$/u, '/')
  let registry = globalThis[HOOK_KEY]
  if (!registry) {
    registry = { installed: false, roots: new Map() }
    globalThis[HOOK_KEY] = registry
  }
  registry.roots.set(logicalRoot, anchorUrl)
  registry.roots.set(physicalRoot, anchorUrl)
  if (!registry.installed) {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const pkg = packageNameOf(specifier)
        if (pkg && STUDIO_RUNTIME_PEERS.has(pkg) && typeof context.parentURL === 'string') {
          for (const [prefix, targetAnchor] of registry.roots) {
            if (context.parentURL.startsWith(prefix)) {
              return nextResolve(specifier, { ...context, parentURL: targetAnchor })
            }
          }
        }
        return nextResolve(specifier, context)
      },
    })
    registry.installed = true
  }
}

registerStudioRuntimePeers()
const worker = await import('../lib/managed-worker.js')
export const { name, Config, inject, apply } = worker
