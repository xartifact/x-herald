import { execFileSync } from 'node:child_process'

// Git's default titles for release branches and version tags.
const version = String.raw`v?\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?`
const release = new RegExp(
  `^Merge (?:branch 'release/${version}'|remote-tracking branch '[^/']+/release/${version}'|tag '${version}')(?: into [^ ]+)?$`,
)

export function isReleaseMerge(subject, parentCount) {
  return parentCount === 2 && release.test(subject)
}

export function validateHistory(revision) {
  const history = execFileSync('git', ['log', '--merges', '--format=%H %P%x09%s', revision, '--'], {
    encoding: 'utf8',
  })
  for (const line of history.split('\n')) {
    if (!line) continue
    const [ids, subject] = line.split('\t')
    const [commit, ...parents] = ids.split(' ')
    if (!isReleaseMerge(subject, parents.length)) {
      throw new Error(`Non-release merge ${commit}: ${subject}. Rebase or squash instead.`)
    }
  }
}

if (import.meta.main) validateHistory(process.argv[2] ?? 'HEAD')
