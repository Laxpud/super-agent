/** 校验并解析当前 DSH 宿主的 Node 可执行文件与 `@deepseek-ai/dsh` 入口，供动态 peer 钩子与受管自更新跟随宿主运行时使用。 */
import { accessSync, closeSync, constants, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import satisfies from 'semver/functions/satisfies.js'
import studio from '../../package.json' with { type: 'json' }

/** 托管发布必须与当前 DSH 宿主共享模块身份的 peer 包名列表（单一事实源）。 */
export const STUDIO_RUNTIME_PEERS = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-host-webserver',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/schemastery',
] as const

export interface LiveDshRuntime {
  nodePath: string
  dshRoot: string
  dshScript: string
  dshVersion: string
}

const dshName = '@deepseek-ai/dsh'
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[a-zA-Z\d-]+(?:\.[a-zA-Z\d-]+)*)?(?:\+[a-zA-Z\d-]+(?:\.[a-zA-Z\d-]+)*)?$/u
const nodeShebang = /^#!\s*\/\S*\/(?:node(?:js)?|env\s+(?:-S\s+)?node(?:js)?)(?:\s|$)/u
const dshScriptArgPattern = /(?:^|[\\/])@deepseek-ai[\\/]dsh[\\/].+\.(?:c|m)?js$/u
const noEntry = { throwIfNoEntry: false } as const

const within = (parent: string, child: string): boolean => {
  const part = relative(parent, child)
  return !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`)
}

const readPrefix = (path: string, size: number): Buffer => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  const buffer = Buffer.alloc(size)
  try { return buffer.subarray(0, readSync(fd, buffer)) } finally { closeSync(fd) }
}

const readManifest = (path: string): Record<string, unknown> | undefined => {
  const info = lstatSync(path, noEntry)
  if (!info?.isFile()) return undefined
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

const resolveExecutable = (path: string): string | undefined => {
  if (!isAbsolute(path)) return undefined
  const real = realpathSync(path)
  if (!lstatSync(real).isFile()) return undefined
  accessSync(real, constants.X_OK)
  return real
}

const validateDshScript = (path: string): string | undefined => {
  const script = resolveExecutable(path)
  if (!script || !/\.(?:c|m)?js$/u.test(script)) return undefined
  const firstLine = readPrefix(script, 256).toString('utf8').split('\n')[0] ?? ''
  if (firstLine.startsWith('#!') && !nodeShebang.test(firstLine)) return undefined
  return script
}

/** 校验指定目录是否为兼容当前 Studio `engines.dsh` 的 `@deepseek-ai/dsh` 安装根，并返回规范路径与入口脚本。 */
const inspectDshInstall = (root: string): Omit<LiveDshRuntime, 'nodePath'> | undefined => {
  const physical = realpathSync(root)
  const manifest = readManifest(join(physical, 'package.json'))
  if (!manifest || manifest.name !== dshName) return undefined
  const version = typeof manifest.version === 'string' ? manifest.version : undefined
  if (!version || !versionPattern.test(version) || !satisfies(version, studio.engines.dsh)) return undefined
  const binField = manifest.bin
  const bin = typeof binField === 'string'
    ? binField
    : binField !== null && typeof binField === 'object' && !Array.isArray(binField) && typeof (binField as Record<string, unknown>).dsh === 'string'
      ? (binField as Record<string, unknown>).dsh as string
      : undefined
  if (!bin) return undefined
  const candidate = resolve(physical, bin)
  if (!within(physical, candidate)) return undefined
  const script = validateDshScript(candidate)
  if (!script || !within(physical, script)) return undefined
  return { dshRoot: physical, dshScript: script, dshVersion: version }
}

/** 判断参数是否为标准 `@deepseek-ai/dsh` 脚本路径；即使旧版本目录已被删除，仍用于识别可随宿主更新的配方。 */
export function isDshScriptArg(argument: string | undefined): boolean {
  return typeof argument === 'string' && isAbsolute(argument) && dshScriptArgPattern.test(argument)
}

/**
 * 解析当前进程对应的有效 DSH 宿主运行时（原生 Node 二进制与兼容的 `@deepseek-ai/dsh` 安装）。
 * 优先从入口脚本 `argv1` 向上反查包根，未命中时再回退校验显式 `DSH_INSTALL_DIR`；任何校验失败均返回 `undefined` 而非抛错。
 */
export function resolveLiveDshRuntime(options: {
  execPath?: string
  argv1?: string
  dshInstallDir?: string
  platform?: NodeJS.Platform
} = {}): LiveDshRuntime | undefined {
  const platform = options.platform ?? process.platform
  const execPath = options.execPath ?? process.execPath
  let nodePath: string | undefined
  try {
    nodePath = resolveExecutable(execPath)
    // Linux 托管重载需要追踪真实 DSH PID，拒绝可能派生额外子进程的 shell 包装器。
    if (!nodePath || (platform === 'linux' && !readPrefix(nodePath, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])))) {
      return undefined
    }
  } catch { return undefined }

  const argv1 = options.argv1 ?? process.argv[1]
  if (typeof argv1 === 'string' && isAbsolute(argv1)) {
    try {
      const script = validateDshScript(argv1)
      if (script) {
        for (let parent = dirname(script); dirname(parent) !== parent; parent = dirname(parent)) {
          try {
            const install = inspectDshInstall(parent)
            if (install && install.dshScript === script) return { nodePath, ...install }
          } catch { /* 继续向上查找真正的 @deepseek-ai/dsh 包根。 */ }
        }
      }
    } catch { /* 入口脚本不可用时继续尝试 DSH_INSTALL_DIR。 */ }
  }

  const installDir = options.dshInstallDir ?? process.env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && isAbsolute(installDir)) {
    try {
      const install = inspectDshInstall(installDir)
      if (install) return { nodePath, ...install }
    } catch { return undefined }
  }
  return undefined
}
