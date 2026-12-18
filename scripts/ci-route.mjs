import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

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

// Files that cannot change what the browser tests build or load. A pull request
// skips e2e only when every changed file matches one of these; anything else,
// including files nobody listed yet, runs e2e.
const NON_RUNTIME_PATTERNS = [
  ...DOCS_ONLY_PATTERNS,
  /^scripts\/[^/]+\.md$/i,
  /^LICEN[CS]E$/,
  /^\.gitignore$/,
  /^\.devcontainer\//,
  /^\.github\/(ISSUE_TEMPLATE\/|CODEOWNERS$|dependabot\.yml$|pull_request_template\.md$)/,
  /^eslint(\.[a-z]+)?\.config\.mjs$/,
  /^scripts\/lint-(new-findings\.mjs|baseline\.json)$/,
  /^scripts\/__tests__\//,
  /^packages\/[^/]+\/(__tests__|__mocks__)\//,
  /^packages\/[^/]+\/(vitest\.config\.mjs|vitest-setup\.ts|tsconfig\.tests\.json)$/
]

/**
 * Parse the build-and-unit matrix from the NODE_MATRIX block in ci.yml:
 *
 *   - node: 22
 *     check-name: build-and-unit
 */
export function parseNodeMatrix(text) {
  const entries = []
  for (const line of text.split('\n')) {
    const node = line.match(/^\s*- node:\s*(\d+)\s*$/)
    if (node) {
      entries.push({ node: Number(node[1]) })
      continue
    }
    const checkName = line.match(/^\s*check-name:\s*(.+?)\s*$/)
    if (checkName && entries.length > 0) {
      entries[entries.length - 1]['check-name'] = checkName[1]
    }
  }
  if (entries.length === 0 || entries.some((entry) => !entry['check-name'])) {
    throw new Error(`NODE_MATRIX needs "- node:" entries with a check-name each:\n${text}`)
  }
  return entries
}

export function routeCi({
  eventName,
  changedFiles = [],
  nodeMatrix,
  primaryNode,
  targetJob = 'all',
  targetNode = 'all',
  runE2eUiInput = 'auto'
}) {
  // A docs-only run uses the first entry's check name, which branch protection requires.
  const primaryMatrix = [{ node: primaryNode, 'check-name': nodeMatrix[0]['check-name'] }]

  if (eventName === 'workflow_dispatch') {
    const runBuildAndUnit = targetJob === 'all' || targetJob === 'build-and-unit'
    const runE2e = targetJob === 'all' || targetJob === 'end-to-end'
    const selected =
      targetNode === 'all'
        ? nodeMatrix
        : nodeMatrix.filter((entry) => String(entry.node) === String(targetNode))

    return {
      run_build_and_unit: runBuildAndUnit,
      run_e2e: runE2e,
      run_e2e_ui: runE2e && runE2eUiInput !== 'false',
      node_matrix: selected.length > 0 ? selected : primaryMatrix,
      reason: `workflow_dispatch(target_job=${targetJob}, node=${targetNode})`
    }
  }

  if (eventName !== 'pull_request' || changedFiles.length === 0) {
    return {
      run_build_and_unit: true,
      run_e2e: true,
      run_e2e_ui: true,
      node_matrix: nodeMatrix,
      reason: eventName === 'push' ? 'push: full matrix + e2e' : 'fallback: full matrix + e2e'
    }
  }

  const matchesAny = (patterns) => (file) => patterns.some((pattern) => pattern.test(file))
  const docsOnly = changedFiles.every(matchesAny(DOCS_ONLY_PATTERNS))
  const needsE2eUi = changedFiles.some(matchesAny(E2E_UI_PATTERNS))
  const needsE2e = needsE2eUi || !changedFiles.every(matchesAny(NON_RUNTIME_PATTERNS))

  let reason = 'pr: docs-only (primary Node only, skip e2e)'
  if (!docsOnly) {
    if (needsE2eUi) {
      reason = 'pr: UI or build changes (full matrix + e2e + e2e:ui)'
    } else if (needsE2e) {
      reason = 'pr: runtime changes (full matrix + e2e smoke)'
    } else {
      reason = 'pr: tests, lint or docs only (full matrix, skip e2e)'
    }
  }

  return {
    run_build_and_unit: true,
    run_e2e: needsE2e,
    run_e2e_ui: needsE2eUi,
    node_matrix: docsOnly ? primaryMatrix : nodeMatrix,
    reason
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
    nodeMatrix: parseNodeMatrix(process.env.NODE_MATRIX ?? ''),
    primaryNode: Number(readFileSync(new URL('../.nvmrc', import.meta.url), 'utf8').trim()),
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
