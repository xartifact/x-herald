#!/usr/bin/env bun
import { writeFileSync } from 'node:fs'

import { Command } from 'commander'

import pkg from '../package.json'
import { GatewayClient, GatewayError } from './client'
import { clearCliToken, configPath, loadCliConfig, saveCliConfig } from './config'
import { runConfigureWizard } from './configure'
import { resolveCredentials } from './credentials'
import { COMMAND_INDEX_JSON, SKILL_DOCS } from './embedded-skills'
import { MOUNTS, executeSpec, unwrap } from './executor'
import { printResult, report } from './output'
import { installSkill } from './skill-install'
import {
  INTERNAL_REFRESH_COMMAND,
  isCacheStale,
  readCachedUpdate,
  refreshCacheNow,
  shouldSkipCheck,
  spawnBackgroundRefresh,
} from './update-check'
import { SPEC_COMMANDS } from './spec-commands'
import { registerSpecCommands } from './spec'
import type { InvocationDeps } from './spec'

const program = new Command()

program
  .name('x-herald')
  .description(
    [
      'x-herald 网关管理 CLI（覆盖全部管理端点）。',
      '认证三级回退：--token > $X_HERALD_TOKEN > `x-herald auth login` 落盘的 token。',
      '输出默认 JSON（适合 agent 与 jq）；`--format table` 仅供人看。',
    ].join('\n'),
  )
  // 版本号只有 package.json 一个真相源：发布流水线断言 tag 与它一致，
  // 这里若再硬编码一份，两边漂移时 `--version` 会如实报出错误版本。
  .version(pkg.version)
  .option('-u, --url <url>', 'API base URL（默认 $X_HERALD_URL 或 http://localhost:3000）')
  .option('-t, --token <token>', '管理员 JWT（默认 $X_HERALD_TOKEN 或配置文件）')
  .option('-k, --api-key <key>', '虚拟密钥，用于 /api/v1 和实例探测（默认 $X_HERALD_API_KEY）')
  .option('-f, --format <format>', 'json | table | raw（默认 json）')
  .option('--workspace <id>', '工作区 ID（默认 $X_HERALD_WORKSPACE_ID）')
  .hook('preAction', () => {
    const id = program.opts().workspace
    if (id !== undefined) {
      if (!id.trim()) throw new Error('工作区 ID 不能为空')
      process.env.X_HERALD_WORKSPACE_ID = id.trim()
    }
  })
  .option('--dry-run', '只打印将发出的请求，不执行')
  .option('--no-update-check', '跳过 GitHub Release 版本检查（也可用 X_HERALD_NO_UPDATE_CHECK=1）')

function credentials() {
  const opts = program.opts()
  return resolveCredentials({ flagUrl: opts.url, flagToken: opts.token, flagApiKey: opts.apiKey })
}

function format(): 'json' | 'table' | 'raw' {
  const value = program.opts().format
  return value === 'table' || value === 'raw' ? value : 'json'
}

const deps: InvocationDeps = {
  baseUrl: () => credentials().baseUrl,
  token: () => credentials().token,
  dryRun: () => Boolean(program.opts().dryRun),
  print: (data) => printResult(data, { format: format() }),
}

// ── auth: login persists a token; the spec table's raw login is skipped ─────
const auth = program.command('auth').description('管理员登录与身份')

auth
  .command('login')
  .description('用管理员密码换取 JWT 并落盘（~/.config/x-herald/config.json，权限 0600）')
  .option('-p, --password <password>', '管理员密码（省略则读 $X_HERALD_ADMIN_PASSWORD）')
  .option('--no-save', '只打印 token，不写文件')
  .action(async (opts: { password?: string; save: boolean }) => {
    const password = opts.password ?? process.env.X_HERALD_ADMIN_PASSWORD
    if (!password) throw new Error('缺少密码：用 --password 或 $X_HERALD_ADMIN_PASSWORD')
    const creds = credentials()
    const result = await new GatewayClient({ baseUrl: creds.baseUrl }).login(password)
    if (!opts.save) {
      process.stdout.write(result.token + '\n')
      return
    }
    const expiresAt = result.expiresIn
      ? Math.floor(Date.now() / 1000) + result.expiresIn
      : undefined
    saveCliConfig({ url: creds.baseUrl, token: result.token, expiresAt })
    report(`已登录 ${creds.baseUrl}；token 保存到 ${configPath()}（权限 0600）`)
  })

auth
  .command('whoami')
  .description('显示当前凭据来源与身份（不打印 token 本身）')
  .action(async () => {
    const creds = credentials()
    const stored = loadCliConfig()
    const identity = creds.token
      ? await new GatewayClient({ baseUrl: creds.baseUrl, token: creds.token }).whoami()
      : null
    printResult(
      {
        url: creds.baseUrl,
        tokenSource: creds.tokenSource ?? 'none',
        hasApiKey: Boolean(creds.apiKey),
        storedUrl: stored.url ?? null,
        expiresAt: stored.expiresAt ? new Date(stored.expiresAt * 1000).toISOString() : null,
        identity,
      },
      { format: format() },
    )
  })

auth
  .command('logout')
  .description('删除本地保存的 token')
  .action(() => {
    clearCliToken()
    report(`已清除 ${configPath()} 中的 token`)
  })

// ── every other admin endpoint, generated from the spec table ───────────────
registerSpecCommands(
  program,
  SPEC_COMMANDS.filter((spec) => spec.group !== 'auth'),
  MOUNTS,
  deps,
  executeSpec,
)

program
  .command('probe <instance> <model>')
  .description('对固定实例执行有限的能力探测，需管理员令牌和虚拟密钥')
  .requiredOption('--checks <list>', 'thinking,sse,tools,json,vision,logprobs,fim，逗号分隔')
  .action(async (instance: string, model: string, opts: { checks: string }) => {
    const { probe } = await import('./probe')
    const plan = { instance, model, checks: [...new Set(opts.checks.split(','))] }
    if (program.opts().dryRun) return printResult(plan, { format: 'json' })
    printResult(await probe(credentials(), plan), { format: 'json' })
  })

// ── escape hatch for endpoints added after this release ─────────────────────
program
  .command('api <method> <path>')
  .description('直接调用任意端点，如 `api GET /api/providers`（覆盖未来新增端点）')
  .option('-b, --body <json>', 'JSON 请求体')
  .option('-H, --header <name:value>', '自定义请求头，可重复', collect, [])
  .option('--query <k=v>', '查询参数，可重复', collect, [])
  .action(
    async (
      method: string,
      path: string,
      opts: { body?: string; query: string[]; header: string[] },
    ) => {
      const headers = new Headers()
      for (const pair of opts.header) {
        const sep = pair.indexOf(':')
        if (sep < 1) throw new Error('请求头应为 name:value')
        headers.set(pair.slice(0, sep).trim(), pair.slice(sep + 1).trim())
      }
      const creds = credentials()
      const url = new URL(path.startsWith('/') ? path : `/${path}`, creds.baseUrl)
      if (url.origin !== new URL(creds.baseUrl).origin) throw new Error('仅支持网关相对路径')
      for (const pair of opts.query) {
        const [key, ...rest] = pair.split('=')
        url.searchParams.set(key, rest.join('='))
      }
      const upper = method.toUpperCase()
      const payload =
        upper === 'GET' || upper === 'DELETE'
          ? undefined
          : JSON.stringify(safeJson(opts.body ?? '{}'))
      if (program.opts().dryRun) {
        printResult(
          {
            method: upper,
            workspaceId: headers.get('x-workspace-id') ?? process.env.X_HERALD_WORKSPACE_ID,
            url: url.toString(),
            body: payload ? JSON.parse(payload) : undefined,
          },
          { format: 'json' },
        )
        return
      }
      const result = await new GatewayClient({
        baseUrl: creds.baseUrl,
        token: creds.token,
      }).requestRaw(url.toString(), { method: upper, headers, body: payload })
      printResult(unwrap(result.json), { format: format() })
    },
  )

function collect(value: string, previous: string[]): string[] {
  return [...previous, value]
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

// ── skill: ship the operator guide with the binary, no checkout required ──────
const skill = program
  .command('skill')
  .description('内嵌运维技能：打印或安装到已存在的 agent 技能目录')

skill
  .command('install')
  .description('把内嵌技能写入 agent 的用户级 skills 目录（默认只写已存在的 runtime）')
  .option(
    '--runtime <id>',
    '只装指定 runtime，可重复（claude | codex | agents | pi | omp | opencode）',
    collect,
    [],
  )
  .option('--all', '写入所有 runtime，目录不存在也创建', false)
  .option('--dir <path>', '装到指定目录（覆盖 runtime 解析）')
  // `--dry-run` is declared on the program, not here: a subcommand flag with the same
  // name is silently satisfied by the parent's parser, so the local default always won.
  // commander passes the Command instance as the final action argument, never a bare
  // options object; `this.opts()` is the same source `spec.ts` reads from.
  .action(function (this: Command) {
    const { runtime, all, dir } = this.opts<{
      runtime: string[]
      all: boolean
      dir?: string
    }>()
    const code = installSkill({
      runtimes: runtime,
      all,
      dir,
      dryRun: Boolean(program.opts().dryRun),
    })
    if (code !== 0) process.exit(code)
  })

skill
  .command('show [file]')
  .description('打印内嵌技能内容（默认 SKILL.md；可选 commands.json 等）')
  .option('--out <path>', '写入文件而不是打印到 stdout')
  .action(function (this: Command, file: string | undefined) {
    const name = file ?? 'SKILL.md'
    const content = name === 'commands.json' ? COMMAND_INDEX_JSON : SKILL_DOCS[name]
    if (content === undefined) {
      const known = [...Object.keys(SKILL_DOCS), 'commands.json'].join(' | ')
      throw new Error(`未知文件: ${name}（可选 ${known}）`)
    }
    const { out } = this.opts<{ out?: string }>()
    if (out) {
      writeFileSync(out, content)
      report(`已写入 ${out}`)
      return
    }
    process.stdout.write(content)
  })

// ── top-level health shortcut, kept because it is the one command operators type blind ──
program
  .command('ping')
  .description('健康检查（等价 `x-herald health health`）')
  .action(async () => {
    const creds = credentials()
    const result = await new GatewayClient({
      baseUrl: creds.baseUrl,
      token: creds.token,
    }).requestRaw(`${creds.baseUrl}/api/health`, { method: 'GET' })
    printResult(unwrap(result.json, 'envelope'), { format: format() })
  })

// ── configure ───────────────────────────────────────────────────────────────
program
  .command('configure')
  .description('配置 AI 编码工具（OpenCode / Claude Code / Pi / Codex）使用本网关')
  .action(async () => {
    await runConfigureWizard(credentials().baseUrl)
  })

/**
 * 版本检查：在命令执行**之后**运行，且只写 stderr。
 *
 * 三个理由决定它不能放在前面：
 *  - stdout 是机器契约（Agent 正在 `| jq`），提示混进去就破坏了解析；
 *  - 网络慢时不该拖慢命令本身；
 *  - 命令失败时也没必要再提示升级——先解决眼前的错误。
 */
function announceUpdateIfAny(): void {
  if (shouldSkipCheck(program.opts().updateCheck === false)) return
  // 只读缓存：命令路径上不发网络请求（实测网络 1.6s vs 读缓存 0.03s）
  const info = readCachedUpdate(pkg.version)
  if (info) report(`\n${info.hint}\n`)
  // 缓存过期时交给脱离父进程的子进程刷新，本次调用立即返回
  if (isCacheStale()) spawnBackgroundRefresh()
}

try {
  // 后台刷新入口必须在解析前短路：它是本进程 spawn 出来的，不该出现在帮助里
  if (process.argv[2] === INTERNAL_REFRESH_COMMAND) {
    await refreshCacheNow()
    process.exit(0)
  }
  await program.parseAsync(process.argv)
  announceUpdateIfAny()
} catch (error) {
  if (error instanceof GatewayError && error.status === 401) {
    report(`${error.message}\n提示：先运行 \`x-herald auth login\`。`)
  } else {
    report(error instanceof Error ? error.message : String(error))
  }
  process.exit(1)
}
