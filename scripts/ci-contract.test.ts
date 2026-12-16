import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

/**
 * Guards for the CI contract documented in `.claude/skills/xartifact-ci/SKILL.md`.
 *
 * The skill tells agents which CI invariants matter; these tests make sure the
 * invariants still exist. Without them the documentation drifts silently — the
 * previous version of the org skill already described an `continue-on-error` E2E
 * step and an unconditional exit-code-99 waiver, neither of which was ever true
 * of this repository.
 *
 * When you change the CI shape, change the skill and these assertions together.
 */

const root = resolve(import.meta.dir, '..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')

const ciScript = read('scripts/ci.sh')
const workflow = read('.github/workflows/docker-build.yml')
const dockerfile = read('Dockerfile')
const prePush = read('.vite-hooks/pre-push')
const commitMsg = read('scripts/commit-msg.mjs')
const skill = read('.claude/skills/xartifact-ci/SKILL.md')

const cliRelease = read('.github/workflows/cli-release.yml')
const installCli = read('scripts/install-cli.sh')
const buildCli = read('scripts/build-cli.sh')

describe('ci.sh contract', () => {
  const stages = [...ciScript.matchAll(/^echo "==> (.+)"$/gm)].map((m) => m[1])
  expect(stages).toEqual([
    'format + lint + typecheck',
    'CI script regression tests',
    'CI contract tests (docs, workflow, hooks stay aligned)',
    'UI tests',
    'ai-agent tests',
    'agent-extensions tests',
    'backend tests',
    'CLI tests',
  ])

  it('reads bun status through PIPESTATUS, not tee', () => {
    expect(ciScript).toContain('PIPESTATUS[0]')
  })

  it('waives exit code 99 only when the summary really is 0 fail', () => {
    // An unconditional waiver would let genuine regressions exit 99 and pass.
    expect(ciScript).toMatch(/BACKEND_STATUS.*-eq 99.*&&.*grep -qE.*0 fail/s)
  })

  it('runs backend tests isolated', () => {
    expect(ciScript).toMatch(/bun test --isolate/)
  })

  it('propagates failures from every stage', () => {
    expect(ciScript).toContain('set -euo pipefail')
  })

  it('documents the same number of stages the script actually runs', () => {
    // The skill previously described six stages after the script grew a seventh;
    // keep the prose and the script from drifting apart again.
    const actual = [...ciScript.matchAll(/^echo "==> /gm)].length
    for (const path of [
      '.claude/skills/xartifact-ci/SKILL.md',
      '.agents/skills/xartifact-ci/SKILL.md',
    ]) {
      expect(read(path)).toContain(`${actual} 段串行`)
    }
  })
})

describe('skill copies', () => {
  it('keeps the .claude and .agents copies identical', () => {
    // Two directories exist so different agent runtimes can discover the same
    // guidance; divergent copies silently give one runtime stale rules.
    for (const name of ['xartifact-ci', 'x-herald-gateway']) {
      for (const file of readdirSync(resolve(root, '.agents/skills', name))) {
        expect(read(`.agents/skills/${name}/${file}`)).toBe(read(`.claude/skills/${name}/${file}`))
      }
    }
  })
})

describe('test job contract', () => {
  const testJob = workflow.slice(workflow.indexOf('  test:'), workflow.indexOf('  build:'))

  it('has no continue-on-error step, so failures block publishing', () => {
    expect(testJob).not.toContain('continue-on-error')
  })

  it('runs the shared ci.sh gate rather than an ad-hoc command list', () => {
    expect(testJob).toContain('./scripts/ci.sh')
  })
})

describe('release gate ordering', () => {
  it('build waits for tests, deploy waits for both', () => {
    const buildNeeds = /build:\s*\n\s*needs:\s*(\S+)/.exec(workflow)?.[1]
    expect(testNeedsDeployGuard(buildNeeds)).toBe('test')
    expect(workflow).toMatch(/deploy:\s*\n\s*needs:\s*\[test, build\]/)
  })

  it('notification always runs and never shares the deploy runner', () => {
    const notify = workflow.slice(workflow.indexOf('  notify:'))
    expect(notify).toMatch(/if:\s*always\(\)/)
    // The alert channel must survive the runner it reports on going offline.
    expect(notify).toMatch(/runs-on:\s*ubuntu-latest/)
  })
})

it('keeps checkout, cache, artifact and Docker actions off Node 20 releases', () => {
  const minimum = new Map(
    Object.entries({
      'actions/checkout': 5,
      'actions/cache': 5,
      'actions/upload-artifact': 5,
      'docker/setup-qemu-action': 4,
      'docker/setup-buildx-action': 4,
      'docker/login-action': 4,
      'docker/metadata-action': 6,
      'docker/build-push-action': 7,
    }),
  )
  for (const source of [workflow, cliRelease]) {
    for (const [, action, major] of source.matchAll(/uses:\s+([\w-]+\/[\w-]+)@v(\d+)/g)) {
      const required = minimum.get(action)
      if (required) expect(Number(major), action).toBeGreaterThanOrEqual(required)
    }
  }
})

it('copies every workspace manifest before the frozen Docker install', () => {
  const install = dockerfile.indexOf('bun install --frozen-lockfile')
  expect(install).toBeGreaterThan(0)
  const beforeInstall = dockerfile.slice(0, install)
  const { workspaces } = JSON.parse(read('package.json')) as { workspaces: string[] }
  for (const pattern of workspaces) {
    const manifests = new Bun.Glob(pattern + '/package.json')
    for (const file of manifests.scanSync({ cwd: root })) {
      expect(beforeInstall).toContain(
        'COPY ' + file + ' ./' + file.slice(0, -'package.json'.length),
      )
    }
  }
})

describe('build version chain', () => {
  it('declares every build arg in the Dockerfile', () => {
    const args = [
      .../build-args:\s*\|([\s\S]*?)\n\s+[a-z-]+:/.exec(workflow)![1]!.matchAll(/^\s*([A-Z_]+)=/gm),
    ].map((m) => m[1])
    expect(args.length).toBeGreaterThan(0)
    for (const name of args) expect(dockerfile).toContain(`ARG ${name}=`)
  })

  it('promotes the args to ENV so the running container reports them', () => {
    expect(dockerfile).toMatch(/ENV GIT_COMMIT_HASH=\$\{GIT_COMMIT_HASH\}/)
    expect(dockerfile).toMatch(/ENV BUILD_REF=\$\{BUILD_REF\}/)
    expect(dockerfile).toMatch(/ENV APP_VERSION=\$\{APP_VERSION\}/)
  })

  it('deploy asserts the running container reports this build', () => {
    expect(workflow).toMatch(/commitHash/)
    expect(workflow).toMatch(/buildRef/)
  })
})

describe('hook split', () => {
  it('pre-push runs the quality gate plus a routing subset, not the full suite', () => {
    expect(prePush).toContain('bun run check')
    expect(prePush).toContain('route-rule-compiler')
    expect(prePush).not.toMatch(/bun test --isolate/)
  })

  it('commit-msg enforces the documented types and limits', () => {
    for (const type of ['feat', 'fix', 'docs', 'refactor', 'ci', 'chore', 'revert']) {
      expect(commitMsg).toContain(`'${type}'`)
    }
    expect(commitMsg).toMatch(/SUBJECT_MAX = 72/)
  })
})

describe('skill document', () => {
  it('exists and carries front-matter the agents can discover', () => {
    expect(skill.startsWith('---\nname: xartifact-ci\n')).toBe(true)
    expect(skill).toMatch(/^description: /m)
  })

  it('does not claim the stale behaviour it previously documented', () => {
    // The old org skill said E2E was continue-on-error and 99 was waived
    // unconditionally; both were wrong and are now guarded here.
    expect(skill).not.toMatch(/E2E（continue-on-error）/)
    expect(skill).not.toMatch(/if \[ \$test_status -eq 99 \]; then exit 0/)
  })
})

describe('CLI release chain', () => {
  it('publishes on its own tag prefix, never on the image tags', () => {
    // Sharing `v*` with docker-build.yml would tie an operator tool release to a
    // server deployment; sharing the workflow would gate it on the gateway suite.
    const config = Bun.YAML.parse(cliRelease) as { on: { push: { tags: string[] } } }
    expect(config.on.push.tags).toEqual(['cli-v*'])
    // Assert on execution, not prose: the workflow's header comment explains why
    // the gate is not reused, and that explanation must stay legal.
    expect(cliRelease).not.toMatch(/^\s*run:.*scripts\/ci\.sh/m)
  })

  it('refuses to publish when the tag disagrees with the package version', () => {
    expect(cliRelease).toContain('apps/cli/package.json')
    expect(cliRelease).toMatch(/!= package\.json version/)
  })

  it('verifies the embedded skill against the built binary, not the source tree', () => {
    // Static imports are the only thing the binary carries; if embedding breaks,
    // the source tree still looks fine and only the artifact is wrong.
    expect(cliRelease).toMatch(/x-herald-linux-x64 skill show commands\.json/)
    expect(cliRelease).toMatch(/skill install --dir/)
  })

  it('builds every platform build-cli.sh declares', () => {
    const targets = [...buildCli.matchAll(/^ {2}(bun-[a-z0-9-]+)$/gm)].map((m) => m[1])
    const shipped = new Set(targets.map((target) => target.replace(/^bun-/, '')))
    // One asset per `uname` combination the installer can produce.
    for (const platform of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']) {
      expect(shipped.has(platform)).toBe(true)
    }
    expect(buildCli).toContain('SHA256SUMS')
  })

  it('never installs an unverified binary', () => {
    // Download-and-run without a checksum is the failure mode that makes an
    // internal mirror dangerous.
    expect(installCli).toContain('SHA256SUMS')
    expect(installCli).toMatch(/拒绝安装未校验的二进制/)
    expect(installCli).toMatch(/SHA256 不匹配/)
  })

  it('supports an internal mirror and custom install directory', () => {
    expect(installCli).toContain('X_HERALD_CLI_BASE_URL')
    expect(installCli).toContain('X_HERALD_CLI_BIN_DIR')
  })
})

function testNeedsDeployGuard(needs: string | undefined): string | undefined {
  return needs
}

describe('release-only merge policy', () => {
  it('rejects renamed merges before and after conflict resolution', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'herald-merge-'))
    function check(file: string, subject: string) {
      const path = resolve(dir, file)
      writeFileSync(path, subject)
      return spawnSync(process.execPath, ['scripts/commit-msg.mjs', path], { cwd: root }).status
    }
    try {
      const subject = 'fix(ci): ordinary change'
      expect(check('COMMIT_EDITMSG', subject)).toBe(0)
      expect(check('MERGE_MSG', subject)).toBe(1)
      expect(check('MERGE_MSG', "Merge branch 'release/v1.2.3'")).toBe(0)
      writeFileSync(resolve(dir, 'MERGE_HEAD'), 'abc123\n')
      expect(check('COMMIT_EDITMSG', subject)).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('accepts only two-parent merges with Git release titles', async () => {
    const { isReleaseMerge } = await import('./merge-policy.mjs')
    for (const subject of [
      "Merge branch 'release/1.2.3'",
      "Merge remote-tracking branch 'origin/release/v1.2.3-rc.1' into main",
      "Merge tag 'v1.2.3'",
    ]) {
      expect(isReleaseMerge(subject, 2)).toBe(true)
      expect(isReleaseMerge(subject, 3)).toBe(false)
    }
    for (const subject of [
      "Merge remote-tracking branch 'origin/main'",
      "Merge branch 'release/latest'",
      "Merge branch 'feature/1.2.3'",
      'Merge pull request #123 from user/topic',
      'fix(ci): disguise a merge',
    ]) {
      expect(isReleaseMerge(subject, 2)).toBe(false)
    }
  })

  it('checks actual history on push and PR heads without the synthetic GitHub merge', () => {
    expect(prePush).toContain('bun scripts/merge-policy.mjs "$local_sha"')
    expect(workflow).toContain('fetch-depth: 0')
    expect(workflow).toContain(
      'bun scripts/merge-policy.mjs "${{ github.event.pull_request.head.sha || github.sha }}"',
    )
  })
})
