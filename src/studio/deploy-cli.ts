import { parseArgs } from 'node:util'
import { bootstrapStudio, packStudio, rollbackStudio, statusStudio, type StudioDeployDependencies } from './deploy.ts'

const usage = {
  bootstrap: 'bootstrap --profile <name> --install-root <absDir> [--port <port>] [--dsh-home <absDir>] [--state-dir <absDir>] [--repo <absDir>] [--dsh-bin <absPath>] [--node-bin <absPath>] [--remove-bundle] [--allow-live-patch [--remount-host]] [--skip-check] [--dry-run]',
  pack: 'pack [--repo <absDir>] [--out-dir <absDir>] [--dsh-version <ver>] [--state-dir <absDir>] [--skip-build]',
  status: 'status --profile <name> [--dsh-home <absDir>] [--json]',
  rollback: 'rollback --profile <name> (--release <releaseId> | --update <updateId> | --to <releaseId|updateId>) [--dsh-home <absDir>] [--restore-db] [--yes]',
}
const descriptions = {
  bootstrap: 'Back up a profile and configure it to load a managed Studio release. With --allow-live-patch, --remount-host briefly disables an idle Studio Host when changing install roots. Do not start tasks during the switch.',
  pack: 'Create a Studio-only local bundle tarball.',
  status: 'Read the installed release, the live health socket and the latest update.',
  rollback: 'Preview a verified rollback. Use --yes to switch current; --restore-db requires a stopped Host.',
}
type Command = keyof typeof usage
const help = (command?: Command) => command
  ? `${descriptions[command]}\n\nUsage: scripts/studio-deploy ${usage[command]}`
  : `Manage a local Agent Studio deployment.\n\nUsage:\n${Object.values(usage).map(line => `  scripts/studio-deploy ${line}`).join('\n')}\n\nUse <subcommand> --help for command details.`
const string = { type: 'string' } as const
const boolean = { type: 'boolean' } as const
const helpFlag = { ...boolean, short: 'h' } as const
const profileFlags = { profile: string, 'dsh-home': string }
const definitions = {
  bootstrap: { ...profileFlags, 'install-root': string, port: string, 'state-dir': string, repo: string, 'dsh-bin': string,
    'node-bin': string, 'skip-check': boolean, 'dry-run': boolean, 'remove-bundle': boolean, 'allow-live-patch': boolean, 'remount-host': boolean, help: helpFlag },
  pack: { repo: string, 'out-dir': string, 'dsh-version': string, 'state-dir': string, 'skip-build': boolean, help: helpFlag },
  status: { ...profileFlags, json: boolean, help: helpFlag },
  rollback: { ...profileFlags, to: string, release: string, update: string, 'restore-db': boolean, yes: boolean, help: helpFlag },
}

interface CliOptions {
  defaultRepo: string
  stdout?: (line: string) => void
  stderr?: (line: string) => void
  dependencies?: StudioDeployDependencies
}

/** 解析每条命令各自允许的选项；执行失败的状态和错误只写入 stderr，不污染 JSON 输出。 */
export async function runStudioDeployCli(argv: readonly string[], options: CliOptions): Promise<number> {
  const stdout = options.stdout ?? console.log, stderr = options.stderr ?? console.error
  const [command, ...args] = argv
  if (command === undefined || (argv.length === 1 && (command === '--help' || command === '-h'))) { stdout(help()); return 0 }
  if (!Object.hasOwn(usage, command)) { stderr('Unknown command. Run scripts/studio-deploy --help.'); return 1 }
  const kind = command as Command
  const dependencies = { progress: stderr, ...options.dependencies }
  try {
    const { values: parsed, tokens } = parseArgs({ args, options: definitions[kind], strict: true, allowPositionals: false, tokens: true })
    const values: Record<string, unknown> = parsed
    const seen = new Set<string>()
    for (const token of tokens) if (token.kind === 'option') {
      if (seen.has(token.name)) throw new Error(`Duplicate option --${token.name}`)
      seen.add(token.name)
    }
    if (values.help) { stdout(help(kind)); return 0 }
    const value = (key: string) => {
      const input = values[key]
      if (input === '') throw new Error(`Empty --${key}`)
      return typeof input === 'string' ? input : undefined
    }
    const required = (key: string) => {
      const input = value(key)
      if (!input) throw new Error(`Missing --${key}`)
      return input
    }
    const flag = (key: string) => values[key] === true
    const profile = () => ({ profile: required('profile'), dshHome: value('dsh-home') })
    if (kind === 'bootstrap') {
      const port = value('port')
      if (port !== undefined && !/^\d{1,5}$/u.test(port)) throw new Error('Port must be an integer between 1 and 65535')
      const result = await bootstrapStudio({ ...profile(), repo: value('repo') ?? options.defaultRepo, port: port === undefined ? undefined : Number(port),
        installRoot: required('install-root'), stateDir: value('state-dir'), dshBin: value('dsh-bin'), nodeBin: value('node-bin'), skipCheck: flag('skip-check'),
        dryRun: flag('dry-run'), removeBundle: flag('remove-bundle'), allowLivePatch: flag('allow-live-patch'), remountHost: flag('remount-host') }, dependencies)
      stdout(JSON.stringify(result, null, 2))
      if (!result.dryRun) stderr(flag('remount-host') ? 'Studio Host remounted. Check status for channel readiness.'
        : 'Start or restart the profile with the registered Node.js entry to load Studio. The deployment did not stop any process.')
      for (const warning of result.warnings) stderr(warning)
    } else if (kind === 'pack') {
      const result = await packStudio({ repo: value('repo') ?? options.defaultRepo, outDir: value('out-dir'), dshVersion: value('dsh-version'),
        stateDir: value('state-dir'), skipBuild: flag('skip-build') }, dependencies)
      stdout(result.archive)
      stderr(`Studio bundle verified: ${result.rows} rows, ${result.warnings} warnings; fingerprint ${result.artifactFingerprint}`)
    } else if (kind === 'status') {
      const result = await statusStudio(profile())
      if (flag('json')) stdout(JSON.stringify(result, null, 2))
      else {
        const current = result.current?.verified ? `${result.current.releaseId} (${result.current.buildId}, ${result.current.artifactFingerprint})`
          : result.current ? 'verification failed' : 'not managed'
        stdout(`Profile: ${result.profile}\nStudio entry: ${result.entry ?? 'not configured'}${result.enabled ? '' : ' (disabled)'}\nState directory: ${result.stateDir}\nCurrent: ${current}`)
        if (result.selfUpdate) stdout(`Managed update: ${result.selfUpdate.installRoot ?? '—'}; repository: ${result.selfUpdate.repoPath ?? '—'}`)
        stdout(`Webserver: host ${result.webserver.host ?? 'unknown'}; port ${result.webserver.port ?? 'unknown'}; TLS ${result.webserver.tls ? 'enabled' : 'not detected'}`)
        stdout(`Profile conflicts: npm bundle ${result.npmBundleDetected ? 'detected' : 'not detected'}; home patch ${result.homeStudioConflict ? 'contains Studio rows' : 'no Studio rows'}`)
        stdout(`SQLite: ${result.sqlite.state}${result.sqlite.userVersion === null ? '' : ` (user_version ${result.sqlite.userVersion})`}; deployment backups: ${result.backups.length}`)
        const match = result.runningBuildMatchesCurrent === null ? 'unknown' : result.runningBuildMatchesCurrent ? 'yes' : 'no'
        stdout(`Host: ${result.hostState}; running build matches current: ${match}${result.health ? `\nHealth: ${JSON.stringify(result.health)}` : ''}`)
        stdout(`Latest update: ${result.latestUpdate ? JSON.stringify(result.latestUpdate) : 'none'}`)
      }
    } else {
      const to = value('to'), release = value('release'), update = value('update')
      if ([to, release, update].filter(id => id !== undefined).length !== 1) throw new Error('Select exactly one rollback target with --to, --release, or --update')
      const result = await rollbackStudio({ ...profile(), to, release, update, restoreDb: flag('restore-db'), yes: flag('yes') })
      stdout(JSON.stringify(result, null, 2))
      stderr(result.dryRun ? 'Preview only. Pass --yes to apply the rollback.' : 'Rollback applied. Restart the profile to load the selected release; no process was stopped.')
    }
    return 0
  } catch (error) {
    stderr(`studio-deploy: ${error instanceof Error ? error.message : 'Operation failed'}`)
    return 1
  }
}
