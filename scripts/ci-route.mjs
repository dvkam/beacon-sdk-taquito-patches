import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const ALL_NODE_ENTRIES = [
  { node: 22, 'check-name': 'build-and-unit' },
  { node: 24, 'check-name': 'build-and-unit (Node 24)' },
  { node: 26, 'check-name': 'build-and-unit (Node 26)' }
]

// Even a single-node matrix must publish the required branch protection check.
const PRIMARY_NODE_ENTRIES = [{ node: 24, 'check-name': 'build-and-unit' }]

const E2E_UI_PATTERNS = [
  /^assets\//,
  /^packages\/beacon-ui\//,
  /^packages\/beacon-dapp\/src\/events\.ts$/,
  /^e2e\/ui-viewport-rendering\.spec\.ts$/,
  /^examples\//,
  /^scripts\/static-server\.js$/,
  /^playwright\.config\.ts$/,
  /^webpack.*\.js$/,
  /^packages\/[^/]+\/webpack.*\.js$/,
  /^package\.json$/,
  /^package-lock\.json$/
]

const DOCS_ONLY_PATTERNS = [
  /^docs\//,
  /^[^/]+\.md$/i,
  /^packages\/[^/]+\/README\.md$/i,
  /^\.prettierrc$/,
  /^\.prettierignore$/
]

const E2E_TRIGGER_PATTERNS = [
  /^packages\/[^/]+\/(rollup|vite)\.config\./,
  /^tsconfig.*\.json$/,
  /^scripts\/workspace-utils\.mjs$/,
  /^packages\/[^/]+\/src\//,
  /^packages\/[^/]+\/package\.json$/,
  /^packages\/[^/]+\/tsconfig.*\.json$/,
  /^packages\/[^/]+\/webpack.*\.js$/,
  /^e2e\//,
  /^examples\//,
  /^scripts\/static-server\.js$/,
  /^playwright\.config\.ts$/,
  /^webpack.*\.js$/,
  /^server\.ts$/,
  /^package\.json$/,
  /^package-lock\.json$/,
  /^scripts\/(generate-wallet-list|run-workspaces|webpack-all|check-playwright-image|npm11)\./,
  /^\.github\/workflows\/ci\.yml$/
]

export function routeCi({
  eventName,
  changedFiles = [],
  targetJob = 'all',
  targetNode = 'all',
  runE2eUiInput = 'auto'
}) {
  if (eventName === 'workflow_dispatch') {
    const runBuildAndUnit = targetJob === 'all' || targetJob === 'build-and-unit'
    const runE2e = targetJob === 'all' || targetJob === 'end-to-end'
    const nodeMatrix =
      targetNode === 'all'
        ? ALL_NODE_ENTRIES
        : ALL_NODE_ENTRIES.filter((entry) => String(entry.node) === String(targetNode))

    return {
      run_build_and_unit: runBuildAndUnit,
      run_e2e: runE2e,
      run_e2e_ui: runE2e && runE2eUiInput !== 'false',
      node_matrix: nodeMatrix.length > 0 ? nodeMatrix : PRIMARY_NODE_ENTRIES,
      reason: `workflow_dispatch(target_job=${targetJob}, node=${targetNode})`
    }
  }

  if (eventName !== 'pull_request' || changedFiles.length === 0) {
    return {
      run_build_and_unit: true,
      run_e2e: true,
      run_e2e_ui: true,
      node_matrix: ALL_NODE_ENTRIES,
      reason: eventName === 'push' ? 'push: full matrix + e2e' : 'fallback: full matrix + e2e'
    }
  }

  const docsOnly = changedFiles.every((file) =>
    DOCS_ONLY_PATTERNS.some((pattern) => pattern.test(file))
  )
  const needsE2eUi = changedFiles.some((file) =>
    E2E_UI_PATTERNS.some((pattern) => pattern.test(file))
  )
  const needsE2e =
    needsE2eUi ||
    changedFiles.some((file) => E2E_TRIGGER_PATTERNS.some((pattern) => pattern.test(file)))

  return {
    run_build_and_unit: true,
    run_e2e: needsE2e,
    run_e2e_ui: needsE2eUi,
    node_matrix: docsOnly ? PRIMARY_NODE_ENTRIES : ALL_NODE_ENTRIES,
    reason: docsOnly
      ? 'pr: docs-only (primary Node 24, skip e2e)'
      : needsE2e
        ? needsE2eUi
          ? 'pr: runtime + UI changes (full matrix + e2e + e2e:ui)'
          : 'pr: runtime changes (full matrix + e2e smoke)'
        : 'pr: non-runtime changes (full matrix, skip e2e)'
  }
}

function getChangedFiles(baseSha, headSha) {
  if (!baseSha || !headSha) return []
  try {
    const out = execFileSync('git', ['diff', '--name-only', `${baseSha}...${headSha}`], {
      encoding: 'utf8'
    })
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

function main() {
  const eventName = process.env.EVENT_NAME ?? ''
  const changedFiles =
    eventName === 'pull_request' ? getChangedFiles(process.env.BASE_SHA, process.env.HEAD_SHA) : []

  const decision = routeCi({
    eventName,
    changedFiles,
    targetJob: process.env.TARGET_JOB || 'all',
    targetNode: process.env.TARGET_NODE || 'all',
    runE2eUiInput: process.env.RUN_E2E_UI || 'auto'
  })

  const lines = [
    `run_build_and_unit=${decision.run_build_and_unit}`,
    `run_e2e=${decision.run_e2e}`,
    `run_e2e_ui=${decision.run_e2e_ui}`,
    `node_matrix=${JSON.stringify({ include: decision.node_matrix })}`,
    `reason=${decision.reason}`
  ]

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`)
  }
  console.log(lines.join('\n'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
