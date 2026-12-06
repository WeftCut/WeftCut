import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parse } from 'yaml'

import { MARKER_PREFIX, WORKFLOW_PATH, findTestedRun } from './ci-reuse.mjs'

const REPO = 'o/r'
const SHA = 'c'.repeat(40)
const TREE = 't'.repeat(40)
const HEAD = 'h'.repeat(40)

/** A fake REST API: the merged commit, the pull requests it belongs to, the markers and their runs. */
function fakeApi({ pulls = [{ merge_commit_sha: SHA, head: { sha: HEAD } }], artifacts = [], runs = {} } = {}) {
  const calls = []
  const api = async (p) => {
    calls.push(p)
    if (p === `repos/${REPO}/commits/${SHA}`) return { sha: SHA, commit: { tree: { sha: TREE } } }
    if (p.startsWith(`repos/${REPO}/commits/${SHA}/pulls`)) return pulls
    if (p.startsWith(`repos/${REPO}/actions/artifacts?name=${MARKER_PREFIX}${TREE}&`)) return { artifacts }
    const run = p.match(/actions\/runs\/(\d+)$/)?.[1]
    if (run && runs[run]) return runs[run]
    throw new Error(`unexpected ${p}`)
  }
  return { api, calls }
}
const marker = (id, head = HEAD, extra = {}) => ({ expired: false, workflow_run: { id, head_sha: head }, ...extra })
const prRun = (id, extra = {}) => ({ id, path: WORKFLOW_PATH, event: 'pull_request', html_url: `https://x/${id}`, ...extra })

test('a marker from the merged pull request\'s electron-ci run is reused', async () => {
  const { api } = fakeApi({ artifacts: [marker(7)], runs: { 7: prRun(7) } })
  const { tree, run } = await findTestedRun(api, REPO, SHA)
  assert.equal(tree, TREE)
  assert.equal(run.id, 7)
})

test('a direct push, with no pull request merged as it, is never reused', async () => {
  const { api, calls } = fakeApi({ pulls: [], artifacts: [marker(7)], runs: { 7: prRun(7) } })
  assert.equal((await findTestedRun(api, REPO, SHA)).run, null)
  assert.ok(!calls.some((p) => p.includes('/artifacts')), 'no marker is even looked up')
})

test('a pull request that only contains the commit, not merged as it, does not count', async () => {
  const { api } = fakeApi({ pulls: [{ merge_commit_sha: 'x'.repeat(40), head: { sha: HEAD } }], artifacts: [marker(7)], runs: { 7: prRun(7) } })
  assert.equal((await findTestedRun(api, REPO, SHA)).run, null)
})

test('a marker named for this tree but uploaded by another head is not trusted', async () => {
  const { api } = fakeApi({ artifacts: [marker(7, 'f'.repeat(40))], runs: { 7: prRun(7) } })
  assert.equal((await findTestedRun(api, REPO, SHA)).run, null)
})

test('a marker from another workflow or event is not trusted', async () => {
  for (const run of [prRun(7, { path: '.github/workflows/other.yml' }), prRun(7, { event: 'workflow_dispatch' })]) {
    const { api } = fakeApi({ artifacts: [marker(7)], runs: { 7: run } })
    assert.equal((await findTestedRun(api, REPO, SHA)).run, null, JSON.stringify(run))
  }
})

test('an expired marker is skipped and a later valid one still counts', async () => {
  const { api } = fakeApi({ artifacts: [marker(6, HEAD, { expired: true }), marker(7)], runs: { 6: prRun(6), 7: prRun(7) } })
  assert.equal((await findTestedRun(api, REPO, SHA)).run.id, 7)
})

test('an API error propagates, for the caller to turn into a full run', async () => {
  const api = async () => { throw new Error('HTTP 502') }
  await assert.rejects(findTestedRun(api, REPO, SHA), /502/)
})

const workflow = parse(readFileSync(new URL('../../../.github/workflows/electron-ci.yml', import.meta.url), 'utf8'))
const jobs = workflow.jobs

test('the marker is uploaded only by a pull-request run whose every gate passed, under the name the lookup reads', () => {
  const job = jobs['tested-tree']
  assert.deepEqual([...job.needs].sort(), ['checks', 'compare', 'e2e', 'rust-test', 'unit-linux'])
  assert.equal(job.if, "github.event_name == 'pull_request'", 'no status function: a red or skipped gate skips the upload')
  const upload = job.steps.find((s) => String(s.uses).startsWith('actions/upload-artifact@'))
  assert.ok(upload.with.name.startsWith(MARKER_PREFIX), upload.with.name)
})

test('a reused push skips every test job and fails open to a full run', () => {
  assert.equal(jobs['release-plan'].outputs.reuse, '${{ steps.reuse.outputs.reuse }}')
  const step = jobs['release-plan'].steps.find((s) => s.id === 'reuse')
  assert.equal(step['continue-on-error'], true, 'a crashed lookup must not stop the run')
  assert.match(step.if, /steps\.plan\.outputs\.publish == 'false'/, 'a release push always runs the full suite')
  for (const name of ['e2e', 'checks', 'rust-test', 'unit-linux']) {
    assert.ok([jobs[name].needs].flat().includes('release-plan'), `${name} needs release-plan`)
    assert.ok(jobs[name].if.includes("needs.release-plan.outputs.reuse != 'true'"), `${name}: ${jobs[name].if}`)
  }
  assert.ok(jobs.summary.if.includes("needs.release-plan.outputs.reuse != 'true'"), jobs.summary.if)
  assert.ok(jobs['main-cache'].if.includes("needs.release-plan.outputs.reuse == 'true'"), jobs['main-cache'].if)
})
