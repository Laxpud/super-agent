import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { lockStudioHostDirectory } from '../src/managed-worker/state-lock.ts'
import { ManagedWorkerStore } from '../src/managed-worker/store.ts'
import { RELEASE_ASSETS } from '../src/studio/build-info.ts'
import { bootstrapStudio, packStudio, rollbackStudio } from '../src/studio/deploy.ts'
import { runStudioDeployCli } from '../src/studio/deploy-cli.ts'
import { openStudioHealthSocket } from '../src/studio/health.ts'
import type { StudioSelfUpdateRecord } from '../src/studio/protocol.ts'
import { atomicJson, copyRelease, releaseTarget, verifyRelease } from '../src/studio/self-update-files.ts'
import { STUDIO_DB } from '../src/studio/settings-protocol.ts'

const root = realpathSync(join(import.meta.dirname, '..'))
const cleanup: (() => void | Promise<void>)[] = []
const privateDir = (path: string) => { mkdirSync(path, { recursive: true, mode: 0o700 }); return path }
const privateFile = (path: string, contents: string) => writeFileSync(path, contents, { mode: 0o600 })
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const mode = (path: string) => lstatSync(path).mode & 0o777
const fileClient = 'studio-web/lib/client.js'
const feishuSecret = 'secret-that-the-cli-must-not-print'
const binding = { appId: 'cli_0123456789abcdef', ownerOpenId: 'ou_owner', botOpenId: 'ou_bot', chatId: 'oc_chat' }
const retired = ['guiDocumentInbox', 'documentContinuations', 'advisor', 'memory', 'feishuDocumentInbox', 'feishuTextInbox']
const studioIds = ['agent-studio-managed-worker', 'agent-studio-managed-worker-preset', 'agent-studio-assistant-preset', 'agent-studio-leader-preset']

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const run of cleanup.splice(0).reverse()) await run()
})

function temp() {
  const path = mkdtempSync(join(realpathSync('/tmp'), 'sdp-'))
  cleanup.push(() => { if (realpathSync(path) === path) rmSync(path, { recursive: true }) })
  return path
}

/** 使用 Git plumbing 构造有效的隔离 HEAD，不依赖用户身份或工作区 Git 状态。 */
function gitFixture(repo: string) {
  const git = (args: string[], input?: string) => execFileSync('git', args, { cwd: repo, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@invalid.test', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@invalid.test' } }).trim()
  git(['init', '--quiet', '--initial-branch=main'])
  const tree = git(['mktree'], '')
  const commit = git(['commit-tree', tree, '-m', 'fixture'])
  git(['update-ref', 'refs/heads/main', commit])
  return commit.slice(0, 7)
}

async function yamlCodec() {
  const here = createRequire(import.meta.url)
  const include = createRequire(here.resolve('@deepseek-ai/cordis/package.json')).resolve('@deepseek-ai/cordis-plugin-include')
  const { entryListSchema: schema, applyEntryPatches } = await import(include) as {
    entryListSchema: unknown; applyEntryPatches(rows: unknown[], patches: unknown, warn: (warning: unknown) => void): unknown[]
  }
  const yaml = createRequire(include)('js-yaml') as { load(text: string, options: { schema: unknown }): Record<string, unknown>[] }
  const parse = (text: string) => yaml.load(text, { schema })
  return { parse, applyEntryPatches }
}

function fixture() {
  const dir = temp(), repo = privateDir(join(dir, 'repo')), dshHome = privateDir(join(dir, 'dsh'))
  const profile = 'deploy-fixture', profileDir = privateDir(join(dshHome, 'profiles', profile)), stateDir = privateDir(join(dir, 's'))
  const installRoot = join(dir, 'i'), patchPath = join(profileDir, 'cordis.patch.yml'), db = join(stateDir, STUDIO_DB)
  const dependencies = { '@larksuiteoapi/node-sdk': '1.76.0', 'proper-lockfile': '4.1.2', zod: '4.4.3' }
  privateFile(join(repo, 'package.json'), JSON.stringify({ name: 'agent-studio', version: '0.1.0', type: 'module', license: 'MIT', engines: { node: '>=24' }, dependencies }))
  copyFileSync(join(root, 'cordis.patch.yml'), join(repo, 'cordis.patch.yml'))
  for (const path of ['tsdown.config.ts', 'pnpm-lock.yaml', 'src/managed-worker/index.ts', 'src/studio-web/index.tsx',
    'lib/managed-worker.js', 'lib/self-update-runner.js', 'studio-web/index.js', 'locale/en.json', 'prompts/studio.md',
    'skills/studio/SKILL.md', 'README.md', 'LICENSE']) {
    privateDir(dirname(join(repo, path)))
    privateFile(join(repo, path), 'fixture\n')
  }
  privateDir(dirname(join(repo, fileClient)))
  const build = vi.fn((path: string, buildId: string, script: 'build' | 'check') => {
    expect(path).toBe(repo)
    expect(['build', 'check']).toContain(script)
    privateFile(join(repo, fileClient), `/* agent-studio-build:${buildId} */\n`)
  })
  privateFile(join(repo, fileClient), '/* agent-studio-build:fixture-local */\n')
  // 模拟仓库 pnpm 布局，同时保留真实三方依赖树供部署复制，测试时不访问注册表。
  symlinkSync(join(root, 'node_modules'), join(repo, 'node_modules'), 'dir')
  const shortSha = gitFixture(repo)
  const script = join(dir, 'dsh-fixture.mjs')
  privateFile(script, '#!/usr/bin/env node\n'); chmodSync(script, 0o700)
  const patchText = `- id: webserver
  config:
    host: 127.0.0.1
    visible: !!js process.platform === 'linux'
- insert:
    - id: unrelated
      name: unrelated-plugin
      config:
        token: ${feishuSecret}
- id: agent-studio-managed-worker
  disabled: true
  config:
    stateDir: ${stateDir}
    studioCwd: ${repo}
    studioFeishuCredentialId: fixture-credential
    feishuConversation: ${JSON.stringify(binding)}
    assistantModel: {provider: offline, model: assistant}
    leaderModel: {provider: offline, model: leader}
    workerModelRoutes: []
    workerModelDefaults: {}
${retired.map(key => `    ${key}: {obsolete: true}`).join('\n')}
`
  privateFile(patchPath, patchText)
  privateFile(join(profileDir, 'package.json'), JSON.stringify({ dependencies: { 'agent-studio': '0.1.0' } }))
  const options = { repo, profile, dshHome, installRoot, dshBin: script, nodeBin: process.execPath, port: 32017, skipCheck: true }
  return { dir, repo, shortSha, dshHome, profile, profileDir, stateDir, installRoot, patchText, patchPath, db, build, options }
}

function cli(f: ReturnType<typeof fixture>, args: string[]) {
  const stdout: string[] = [], stderr: string[] = []
  return runStudioDeployCli(args, { defaultRepo: f.repo, stdout: line => stdout.push(line), stderr: line => stderr.push(line), dependencies: { build: f.build } })
    .then(code => ({ code, stdout: stdout.join('\n'), stderr: stderr.join('\n') }))
}

it('plans a no-write bootstrap and rejects unsupported options or overlapping coordinates', async () => {
  const f = fixture()
  const before = readdirSync(f.dir).sort()
  const result = await bootstrapStudio({ ...f.options, dryRun: true }, { build: f.build })
  expect(result).toMatchObject({ dryRun: true, stateDir: f.stateDir, existingHost: false, selfUpdate: { installRoot: f.installRoot, healthTimeoutMs: 30_000 } })
  expect(JSON.stringify(result)).not.toContain(feishuSecret)
  expect(readFileSync(f.patchPath, 'utf8')).toBe(f.patchText)
  expect(readdirSync(f.dir).sort()).toEqual(before)
  expect(readdirSync(f.stateDir)).toEqual([])
  expect(f.build).not.toHaveBeenCalled()
  for (const installRoot of [join(f.repo, 'installed'), join(f.dshHome, 'installed'), join(f.stateDir, 'installed'), f.dir]) {
    await expect(bootstrapStudio({ ...f.options, installRoot, dryRun: true })).rejects.toThrow(/overlap/u)
  }
  symlinkSync(f.repo, join(f.dir, 'alias'))
  await expect(bootstrapStudio({ ...f.options, installRoot: join(f.dir, 'alias', 'new'), dryRun: true })).rejects.toThrow(/symbolic links/u)
  for (const port of [0, 65_536, 1.25, Number.NaN]) await expect(bootstrapStudio({ ...f.options, port, dryRun: true })).rejects.toThrow(/Port/u)
  await expect(bootstrapStudio({ ...f.options, profile: 'absent', dryRun: true })).rejects.toThrow(/does not exist/u)
  await expect(bootstrapStudio({ ...f.options, stateDir: 'relative', dryRun: true })).rejects.toThrow(/absolute/u)
  const shim = join(f.dir, 'dsh-shim.js')
  privateFile(shim, '#!/bin/sh\nexit 0\n'); chmodSync(shim, 0o700)
  await expect(bootstrapStudio({ ...f.options, dshBin: shim, dryRun: true })).rejects.toThrow(/not a wrapper/u)
  await expect(bootstrapStudio({ ...f.options, nodeBin: shim, dryRun: true })).rejects.toThrow(/not a wrapper/u)
  expect(await cli(f, ['status', '--bogus'])).toMatchObject({ code: 1, stderr: expect.stringContaining('Unknown option') })
  expect(await cli(f, ['bootstrap', '--install-root', f.installRoot, '--port', '5'])).toMatchObject({ code: 1, stderr: expect.stringContaining('Missing --profile') })
  expect(await cli(f, ['bootstrap', '--port', '1e3'])).toMatchObject({ code: 1, stderr: expect.stringContaining('Port') })
})

it('takes over a profile, retains unrelated YAML expressions and creates a mode-restricted SQLite backup', async () => {
  const f = fixture()
  using db = new DatabaseSync(f.db)
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE facts(text TEXT); INSERT INTO facts VALUES ('from the live WAL');")
  const result = await bootstrapStudio(f.options, { build: f.build })
  if (result.dryRun) throw new Error('Expected applied bootstrap')
  expect(f.build).toHaveBeenCalledExactlyOnceWith(f.repo, result.buildId, 'build')
  expect(result.warnings).toEqual([expect.stringContaining('old agent-studio bundle')])
  const target = releaseTarget(f.installRoot)
  expect(readlinkSync(join(f.installRoot, 'current'))).toBe(`releases/${result.releaseId}`)
  expect(verifyRelease(target, result.buildId)).toBe(result.artifactFingerprint)
  expect(json(join(f.installRoot, '.studio-owner.json'))).toEqual({ stateDirHash: createHash('sha256').update(f.stateDir).digest('hex') })
  for (const path of [target, f.installRoot, join(f.installRoot, 'releases'), result.backupDir]) expect(mode(path)).toBe(0o700)
  for (const filename of ['cordis.patch.yml', 'package.json', STUDIO_DB]) expect(mode(join(result.backupDir, filename))).toBe(0o600)
  expect(readFileSync(join(result.backupDir, 'cordis.patch.yml'), 'utf8')).toBe(f.patchText)
  using copy = new DatabaseSync(join(result.backupDir, STUDIO_DB), { readOnly: true })
  expect(copy.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' })
  expect(copy.prepare('SELECT text FROM facts').get()).toEqual({ text: 'from the live WAL' })
  const req = createRequire(join(target, 'package.json'))
  for (const name of ['@larksuiteoapi/node-sdk', 'proper-lockfile', 'zod']) expect(req.resolve(name)).toMatch(new RegExp(`^${f.installRoot}/node_modules/`, 'u'))
  expect(req('@larksuiteoapi/node-sdk')).toHaveProperty('Client')
  const { parse } = await yamlCodec()
  const rows = parse(readFileSync(f.patchPath, 'utf8'))
  expect(rows[0]).toEqual({ id: 'webserver', config: { host: '127.0.0.1', visible: { __jsExpr: "process.platform === 'linux'" } } })
  expect(rows[1]).toMatchObject({ insert: [{ id: 'unrelated', config: { token: feishuSecret } }] })
  const inserted = rows[2]?.insert as { id: string; name: string; disabled?: boolean; config: Record<string, unknown> }[]
  expect(inserted.map(row => row.id)).toEqual(studioIds)
  expect(inserted.every(row => !row.disabled)).toBe(true)
  const host = inserted[0]!
  expect(host.name).toMatch(/^file:\/\/.*\/current\/studio-web\/index\.js$/u)
  expect(host.config).toMatchObject({ stateDir: f.stateDir, feishuConversation: binding, studioFeishuCredentialId: 'fixture-credential',
    studioCwd: f.repo, assistantModel: { provider: 'offline', model: 'assistant' }, leaderModel: { provider: 'offline', model: 'leader' },
    workerModelRoutes: [], workerModelDefaults: {}, selfUpdate: { repoPath: f.repo, installRoot: f.installRoot, healthTimeoutMs: 30_000,
      reloadCommand: { executable: realpathSync(process.execPath), args: [f.options.dshBin, '--profile', f.profile, '--host', '127.0.0.1', '--port', '32017', '--no-open'] } } })
  for (const key of retired) expect(host.config).not.toHaveProperty(key)
  expect(JSON.stringify(result)).not.toContain(feishuSecret)
}, 20_000)

it('packages every release asset with normalized modes and four Cordis Include rows without warnings', async () => {
  const f = fixture(), outDir = join(f.dir, 'out')
  const result = await packStudio({ repo: f.repo, outDir, dshVersion: '0.2.2-rc.5', stateDir: f.stateDir, skipBuild: true }, { build: f.build })
  expect(f.build).not.toHaveBeenCalled()
  expect(result).toMatchObject({ buildId: 'fixture-local', rows: 4, warnings: 0 })
  expect(result.version).toMatch(new RegExp(`^0\\.1\\.0-local\\.g${f.shortSha}\\.h[a-f0-9]{12}$`, 'u'))
  const unpacked = privateDir(join(f.dir, 'unpacked')), pkg = join(unpacked, 'package')
  execFileSync('tar', ['-xzf', result.archive, '-C', unpacked])
  expect(readdirSync(pkg).sort()).toEqual([...RELEASE_ASSETS, 'README.md', 'LICENSE'].sort())
  const walk = (path: string) => {
    if (lstatSync(path).isDirectory()) { expect(mode(path)).toBe(0o755); for (const name of readdirSync(path)) walk(join(path, name)) }
    else { expect(lstatSync(path).isFile()).toBe(true); expect(mode(path)).toBe(0o644) }
  }
  walk(pkg)
  expect(verifyRelease(pkg, result.buildId)).toBe(result.artifactFingerprint)
  expect(json(join(pkg, 'package.json'))).toMatchObject({ engines: { dsh: '0.2.2-rc.5' }, peerDependencies: { '@deepseek-ai/dsh-llm': '0.2.2-rc.5' } })
  const { parse, applyEntryPatches } = await yamlCodec(), warning = vi.fn()
  const rows = applyEntryPatches([], parse(readFileSync(join(pkg, 'cordis.patch.yml'), 'utf8')), warning)
  expect(rows.map(row => (row as Record<string, unknown>).id)).toEqual(studioIds)
  expect(warning).not.toHaveBeenCalled()
  expect(rows[0]).toMatchObject({ name: './studio-web/index.js', config: { stateDir: f.stateDir } })
  expect(rows.every(row => !(row as Record<string, unknown>).disabled)).toBe(true)
})

it('projects only public status fields from a live private health socket and the latest update record', async () => {
  const f = fixture(), applied = await bootstrapStudio(f.options, { build: f.build })
  if (applied.dryRun) throw new Error('Expected applied bootstrap')
  const run = (phase: StudioSelfUpdateRecord['phase'], updatedAt: number) => {
    const updateId = randomUUID(), dir = privateDir(join(f.stateDir, 'updates', updateId))
    atomicJson(dir, 'state.json', { updateId, phase, updatedAt, logRef: feishuSecret, failureCode: 'RECOVERY_UNCONFIRMED' })
    return updateId
  }
  run('succeeded', 1)
  const updateId = run('recovery_required', 2)
  const health = { pid: process.pid, ready: true, phase: 'ready' as const, buildId: applied.buildId,
    artifactFingerprint: applied.artifactFingerprint, origin: `http://127.0.0.1:${f.options.port}`, version: '0.1.0',
    sqlite: { ok: true, version: 2, token: feishuSecret }, ok: true, configOk: true, feishu: 'disabled' as const, secret: feishuSecret }
  const close = await openStudioHealthSocket(f.stateDir, () => health)
  cleanup.push(close)
  const args = ['status', '--profile', f.profile, '--dsh-home', f.dshHome, '--json']
  const result = await cli(f, args)
  expect(result.code, result.stderr).toBe(0)
  expect(result.stdout).not.toMatch(/secret-that|fixture-credential|ou_owner|reloadCommand/u)
  expect(JSON.parse(result.stdout)).toMatchObject({ profile: f.profile, stateDir: f.stateDir, current: { verified: true, releaseId: applied.releaseId },
    selfUpdate: { repoPath: f.repo, installRoot: f.installRoot, port: 32017 }, health: { pid: process.pid, ready: true, phase: 'ready',
      buildId: applied.buildId, artifactFingerprint: applied.artifactFingerprint, origin: health.origin, sqlite: { ok: true, version: 2 }, feishu: 'disabled' },
    latestUpdate: { updateId, phase: 'recovery_required', failureCode: 'RECOVERY_UNCONFIRMED', logRef: 'controller.log' } })
  privateFile(join(releaseTarget(f.installRoot), 'locale/en.json'), 'tampered')
  expect(JSON.parse((await cli(f, args)).stdout).current).toEqual({ verified: false })
}, 20_000)

it('previews rollback, switches verified releases, and restores only a sealed database while no Host is alive', async () => {
  const f = fixture(), first = await bootstrapStudio(f.options, { build: f.build })
  const second = await bootstrapStudio(f.options, { build: f.build })
  if (first.dryRun || second.dryRun) throw new Error('Expected applied bootstrap')
  const opts = { profile: f.profile, dshHome: f.dshHome }
  const readCurrent = () => readlinkSync(join(f.installRoot, 'current'))
  expect(await rollbackStudio({ ...opts, to: first.releaseId })).toMatchObject({ dryRun: true, releaseId: first.releaseId })
  expect(readCurrent()).toBe(`releases/${second.releaseId}`)
  await expect(rollbackStudio({ ...opts, to: '../outside', yes: true })).rejects.toThrow(/Invalid rollback/u)
  expect(await rollbackStudio({ ...opts, to: first.releaseId, yes: true })).toMatchObject({ dryRun: false })
  expect(readCurrent()).toBe(`releases/${first.releaseId}`)

  const store = new ManagedWorkerStore(f.db, f.stateDir)
  cleanup.push(() => store.close())
  const updateId = randomUUID(), dir = privateDir(join(f.stateDir, 'updates', updateId)), baseline = join(dir, 'baseline')
  copyRelease(join(f.installRoot, 'releases', second.releaseId), baseline, second.buildId, second.artifactFingerprint)
  const record = { updateId, kind: 'update', phase: 'recovery_required', updatedAt: Date.now(), baselineBuildId: second.buildId,
    baselineFingerprint: second.artifactFingerprint }
  atomicJson(dir, 'state.json', record)
  atomicJson(dir, 'controller.json', { runId: store.runId, stateDir: f.stateDir, installRoot: f.installRoot, record })
  using writer = new DatabaseSync(f.db)
  writer.exec("CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES ('baseline');")
  atomicJson(dir, 'seal.json', store.checkpointAndSeal())
  await store.backupSealedUpdate(join(baseline, `${STUDIO_DB}.bak`))
  store.close()
  writer.exec("UPDATE fixture SET value = 'candidate';"); writer.close()
  const restore = { ...opts, to: updateId, restoreDb: true }
  const releaseLock = await lockStudioHostDirectory(f.stateDir, () => {})
  try {
    const before = readdirSync(dir).sort()
    expect(await rollbackStudio(restore)).toMatchObject({ dryRun: true, restoreDb: true })
    expect(readdirSync(dir).sort()).toEqual(before)
    await expect(rollbackStudio({ ...restore, yes: true })).rejects.toThrow(/Host is running/u)
    expect(readCurrent()).toBe(`releases/${first.releaseId}`)
  } finally { releaseLock() }
  const close = await openStudioHealthSocket(f.stateDir, () => ({ pid: process.pid, ready: false, phase: 'starting', buildId: first.buildId,
    artifactFingerprint: first.artifactFingerprint, version: '0.1.0', sqlite: { ok: true, version: 2 }, ok: false, configOk: true, feishu: 'disabled' }))
  try { await expect(rollbackStudio({ ...restore, yes: true })).rejects.toThrow(/Host is still running/u) } finally { close() }
  const rolled = await rollbackStudio({ ...opts, to: updateId, restoreDb: true, yes: true })
  expect(rolled.releaseId).toMatch(/^rollback-/u)
  expect(readCurrent()).toBe(`releases/${rolled.releaseId}`)
  expect(verifyRelease(releaseTarget(f.installRoot), second.buildId)).toBe(second.artifactFingerprint)
  using restored = new DatabaseSync(f.db, { readOnly: true })
  expect(restored.prepare('SELECT value FROM fixture').get()).toEqual({ value: 'baseline' })
  expect(readFileSync(join(f.repo, 'cordis.patch.yml'))).toEqual(readFileSync(join(root, 'cordis.patch.yml')))
}, 25_000)

it('runs the executable wrapper directly, with a build hint if its entry is absent', async () => {
  const f = fixture(), script = join(privateDir(join(f.dir, 'scripts')), 'studio-deploy')
  const source = join(root, 'scripts/studio-deploy')
  expect(mode(source) & 0o100).toBe(0o100)
  copyFileSync(source, script); chmodSync(script, 0o700)
  privateFile(join(f.dir, 'package.json'), '{"type":"module"}')
  expect(spawnSync(script, ['--help'], { encoding: 'utf8' })).toMatchObject({ status: 1, stderr: expect.stringContaining('pnpm build') })
  // pnpm check 在测试后才构建；没有产物时在隔离目录验证入口签名和 argv 转发，不在单测内重建。
  const built = existsSync(join(root, 'lib/studio-deploy.js'))
  const help = await cli(f, ['--help'])
  privateFile(join(privateDir(join(f.dir, 'lib')), 'studio-deploy.js'),
    `export function runStudioDeployCli(args, {defaultRepo}) { if (args[0] !== '--help' || defaultRepo !== ${JSON.stringify(f.dir + '/')}) return 1; console.log(${JSON.stringify(help.stdout)}); return 0 }`)
  const run = spawnSync(built ? source : script, ['--help'], { encoding: 'utf8' })
  expect(run.status, run.stderr).toBe(0)
  for (const command of ['bootstrap', 'pack', 'status', 'rollback']) expect(run.stdout).toContain(`scripts/studio-deploy ${command}`)
})
