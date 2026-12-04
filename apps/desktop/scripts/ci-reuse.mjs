// Decide whether a push to main can take its test result from the pull-request
// run that already tested the same tree (ADR 0190).
//
//   node scripts/ci-reuse.mjs [--sha <commit>] [--repo owner/name]
//
// --sha and --repo default to the current Actions run. Writes `reuse` and
// `reuse_run` to $GITHUB_OUTPUT and a line to $GITHUB_STEP_SUMMARY when they are
// set, else prints the decision. Needs a token with `actions: read` and
// `pull-requests: read` in GH_TOKEN or GITHUB_TOKEN. Any error decides "no
// reuse": the cost of a wrong miss is one full run, of a wrong hit an untested
// commit.
import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** The artifact a green pull-request run uploads for the tree it tested. */
export const MARKER_PREFIX = 'ci-tested-tree-'
export const WORKFLOW_PATH = '.github/workflows/electron-ci.yml'

/**
 * The electron-ci pull-request run that tested `sha`'s tree, or null.
 *
 * Any run can upload an artifact of any name, a fork's included, so the name is
 * only where to look. A marker counts when its run is electron-ci on a pull
 * request and tested the head of the pull request this commit merged. Such a
 * run executed the workflow in that head, so a workflow edited to forge a
 * marker is part of what lands on main.
 *
 * @param {(path: string) => Promise<any>} api GitHub REST GET, path relative to the API root
 */
export async function findTestedRun(api, repo, sha) {
  const commit = await api(`repos/${repo}/commits/${sha}`)
  const tree = commit.commit.tree.sha
  const pulls = await api(`repos/${repo}/commits/${sha}/pulls?per_page=100`)
  const heads = new Set(pulls.filter((p) => p.merge_commit_sha === commit.sha).map((p) => p.head.sha))
  if (!heads.size) return { tree, run: null, why: 'no pull request merged as this commit' }
  const { artifacts } = await api(`repos/${repo}/actions/artifacts?name=${MARKER_PREFIX}${tree}&per_page=100`)
  for (const a of artifacts) {
    if (a.expired || !heads.has(a.workflow_run?.head_sha)) continue
    const run = await api(`repos/${repo}/actions/runs/${a.workflow_run.id}`)
    if (run.path === WORKFLOW_PATH && run.event === 'pull_request') return { tree, run, why: null }
  }
  return { tree, run: null, why: artifacts.length ? 'no marker from this pull request\'s electron-ci run' : 'no pull-request run tested this tree' }
}

function args(argv) {
  const out = { sha: process.env.GITHUB_SHA, repo: process.env.GITHUB_REPOSITORY }
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[++i]
  if (!out.sha || !out.repo) throw new Error('--sha and --repo are required outside GitHub Actions')
  return out
}

async function main(argv) {
  const { sha, repo } = args(argv)
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN
  const api = async (p) => {
    const res = await fetch(`https://api.github.com/${p}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } })
    if (!res.ok) throw new Error(`${p}: HTTP ${res.status}`)
    return res.json()
  }
  let found
  try {
    found = await findTestedRun(api, repo, sha)
  } catch (err) {
    console.log(`::warning::running the full suite: the tested-tree lookup failed: ${err.message}`)
    found = { tree: '?', run: null, why: 'lookup failed' }
  }
  const { tree, run, why } = found
  const line = run
    ? `Tests reused: tree \`${tree.slice(0, 12)}\` passed in [run ${run.id}](${run.html_url}) of the pull request this commit merged.`
    : `Full suite: ${why} (tree \`${tree.slice(0, 12)}\`).`
  console.log(line)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `reuse=${run ? 'true' : 'false'}\nreuse_run=${run?.id ?? ''}\n`)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2))
