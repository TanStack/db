#!/usr/bin/env node
/**
 * Prints every finished job of a workflow run against the CI duration budget.
 *
 * The aggregate job of a workflow runs this after the other jobs finish, so a
 * PR that pushes a job over budget shows the overrun in its own run, as a
 * workflow warning, instead of being found days later from the issue log.
 * The report does not fail the run: a slow runner is not the PR's fault, but
 * a repeated overrun is a signal to rebalance (`docs/contributing/ci.md`).
 *
 *   node scripts/ci-job-durations.mjs --budget-minutes 10
 *
 * It reads `GITHUB_REPOSITORY`, `GITHUB_RUN_ID`, and `GITHUB_TOKEN` (the
 * workflow token with `actions: read`). Locally, pass a run id and a token:
 *
 *   GITHUB_TOKEN=$(gh auth token) node scripts/ci-job-durations.mjs --run <id>
 *
 * Job time counts from `started_at` to `completed_at`; queue time, from the
 * run's creation to the job's start, is runner concurrency, reported but not
 * budgeted. The job running this script has not completed, so it is omitted.
 */

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index === -1 ? fallback : args[index + 1]
}
const repository = option(`--repo`, process.env.GITHUB_REPOSITORY)
const runId = option(`--run`, process.env.GITHUB_RUN_ID)
const budgetMinutes = Number(option(`--budget-minutes`, `10`))
const token = process.env.GITHUB_TOKEN
if (!repository || !runId || !token)
  throw new Error(
    `ci-job-durations needs GITHUB_REPOSITORY, GITHUB_RUN_ID and GITHUB_TOKEN, or --repo, --run and GITHUB_TOKEN`,
  )

const api = async (path) => {
  const response = await fetch(
    `https://api.github.com/repos/${repository}${path}`,
    {
      headers: {
        accept: `application/vnd.github+json`,
        authorization: `Bearer ${token}`,
        'x-github-api-version': `2022-11-28`,
      },
    },
  )
  if (!response.ok)
    throw new Error(
      `GitHub API ${path}: ${response.status} ${await response.text()}`,
    )
  return response.json()
}

const run = await api(`/actions/runs/${runId}`)
const { jobs } = await api(`/actions/runs/${runId}/jobs?per_page=100`)
const created = Date.parse(run.created_at)
const minutes = (from, to) => (Date.parse(to) - Date.parse(from)) / 60_000
const rows = jobs
  .filter((job) => job.completed_at)
  .map((job) => ({
    name: job.name,
    queued: (Date.parse(job.started_at) - created) / 60_000,
    ran: minutes(job.started_at, job.completed_at),
    conclusion: job.conclusion,
  }))
  .sort((a, b) => b.ran - a.ran)

console.log(
  `Job durations against a ${budgetMinutes} minute budget (queue time is not budgeted):`,
)
for (const row of rows) {
  const over = row.ran > budgetMinutes
  console.log(
    `${over ? `OVER ` : `     `}${row.ran.toFixed(1).padStart(6)} min run  ${row.queued.toFixed(1).padStart(6)} min queued  ${row.name} (${row.conclusion})`,
  )
  if (over)
    console.log(
      `::warning title=CI job over budget::${row.name} ran ${row.ran.toFixed(1)} min, budget ${budgetMinutes} min. See docs/contributing/ci.md to rebalance.`,
    )
}
const queued = rows.filter((row) => row.queued > 10)
if (queued.length > 0)
  console.log(
    `::notice title=CI queue::${queued.length} job(s) waited more than 10 min for a runner; the matrix may be wider than the runners available.`,
  )
