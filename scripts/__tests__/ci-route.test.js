const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '../..')
const ciWorkflow = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8')
const primaryNode = Number(readFileSync(path.join(root, '.nvmrc'), 'utf8').trim())

async function loadRoute() {
  const { routeCi, parseNodeMatrix } = await import('../ci-route.mjs')
  const nodeMatrix = parseNodeMatrix(ciWorkflow)
  return (input) => routeCi({ nodeMatrix, primaryNode, ...input })
}

test('ci-route: reads the build-and-unit matrix from ci.yml', async () => {
  const { parseNodeMatrix } = await import('../ci-route.mjs')
  assert.deepEqual(parseNodeMatrix(ciWorkflow), [
    { node: 22, 'check-name': 'build-and-unit' },
    { node: 24, 'check-name': 'build-and-unit (Node 24)' },
    { node: 26, 'check-name': 'build-and-unit (Node 26)' }
  ])
  assert.throws(() => parseNodeMatrix(''), /NODE_MATRIX/)
  assert.throws(() => parseNodeMatrix('- node: 24\n'), /check-name/)
})

test('ci-route: docs-only PR runs primary Node 24 and skips e2e', async () => {
  const routeCi = await loadRoute()
  const res = routeCi({
    eventName: 'pull_request',
    changedFiles: ['README.md', 'docs/guide.md']
  })
  assert.equal(res.run_build_and_unit, true)
  assert.equal(res.node_matrix[0]['check-name'], 'build-and-unit')
  assert.equal(res.run_e2e, false)
  assert.equal(res.run_e2e_ui, false)
  assert.deepEqual(
    res.node_matrix.map((e) => e.node),
    [primaryNode]
  )
})

test('ci-route: runtime non-UI PR runs full Node matrix and e2e smoke without e2e:ui', async () => {
  const routeCi = await loadRoute()
  const res = routeCi({
    eventName: 'pull_request',
    changedFiles: ['packages/beacon-core/src/storage/Storage.ts']
  })
  assert.equal(res.run_build_and_unit, true)
  assert.equal(res.run_e2e, true)
  assert.equal(res.run_e2e_ui, false)
  assert.deepEqual(
    res.node_matrix.map((e) => e.node),
    [22, 24, 26]
  )
})

test('ci-route: UI PR runs full Node matrix, e2e smoke, and e2e:ui', async () => {
  const routeCi = await loadRoute()
  const res = routeCi({
    eventName: 'pull_request',
    changedFiles: ['packages/beacon-ui/src/components/alert/index.tsx']
  })
  assert.equal(res.run_e2e, true)
  assert.equal(res.run_e2e_ui, true)
})

test('ci-route: examples, static server, and webpack config trigger e2e + e2e:ui', async () => {
  const routeCi = await loadRoute()
  for (const file of ['examples/dapp.html', 'scripts/static-server.js', 'webpack.dapp.config.js']) {
    const res = routeCi({
      eventName: 'pull_request',
      changedFiles: [file]
    })
    assert.equal(res.run_e2e, true, `expected run_e2e for ${file}`)
    assert.equal(res.run_e2e_ui, true, `expected run_e2e_ui for ${file}`)
  }
})

test('ci-route: workflow_dispatch supports targeted single-job and single-node reruns', async () => {
  const routeCi = await loadRoute()
  const res = routeCi({
    eventName: 'workflow_dispatch',
    targetJob: 'build-and-unit',
    targetNode: '26',
    runE2eUiInput: 'false'
  })
  assert.equal(res.run_build_and_unit, true)
  assert.equal(res.run_e2e, false)
  assert.deepEqual(
    res.node_matrix.map((e) => e.node),
    [26]
  )

  const defaultDispatch = routeCi({
    eventName: 'workflow_dispatch',
    targetJob: 'all',
    targetNode: 'all',
    runE2eUiInput: 'auto'
  })
  assert.equal(defaultDispatch.run_e2e, true)
  assert.equal(defaultDispatch.run_e2e_ui, true)
})

test('ci-telemetry: formats sorted Markdown stage table', async () => {
  const { formatSummaryMarkdown } = await import('../ci-telemetry.mjs')
  const md = formatSummaryMarkdown([
    { job: 'build-and-unit (Node 24)', stage: 'test', status: 'pass', elapsed_seconds: 18.4 },
    { job: 'build-and-unit (Node 24)', stage: 'build', status: 'pass', elapsed_seconds: 24.1 }
  ])
  assert.match(md, /\| build-and-unit \(Node 24\) \| build \| pass \| 24\.1 \|/)
  assert.match(md, /Total recorded stage time: \*\*42\.5s\*\*/)
})

test('telemetry fails when a command cannot be launched', () => {
  const { spawnSync } = require('node:child_process')
  const { mkdtempSync, rmSync, readFileSync } = require('node:fs')
  const { tmpdir } = require('node:os')
  const { join } = require('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'ci-stage-'))
  try {
    const file = join(dir, 'result.jsonl')
    const result = spawnSync(process.execPath, [
      require.resolve('../ci-telemetry.mjs'),
      'run',
      '--file',
      file,
      '--',
      join(dir, 'missing')
    ])
    const record = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual([result.status, record.status, record.exit_code], [1, 'fail', 1])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('build inputs trigger browser tests even without source changes', async () => {
  const routeCi = await loadRoute()
  for (const file of [
    'packages/beacon-ui/rollup.config.mjs',
    'packages/beacon-ui/vite.config.ts',
    'assets/alert/alert.css',
    'tsconfig.json',
    'scripts/workspace-utils.mjs'
  ]) {
    const result = routeCi({ eventName: 'pull_request', changedFiles: [file] })
    assert.equal(result.run_e2e, true, file)
    if (file.startsWith('packages/beacon-ui/') || file.startsWith('assets/')) {
      assert.equal(result.run_e2e_ui, true, file)
    }
  }
})

test('ci-route: files outside the non-runtime list run e2e', async () => {
  const routeCi = await loadRoute()
  for (const file of [
    '.nvmrc',
    '.npmrc',
    'scripts/check-sourcemaps.mjs',
    'scripts/ci-route.mjs',
    'vite.config.ts',
    'packages/beacon-ui/assets/logo.svg',
    'test-fixtures/node-consumer/public-api.test.cjs',
    '.github/workflows/release.yml',
    'some/new/file.txt'
  ]) {
    const result = routeCi({ eventName: 'pull_request', changedFiles: [file] })
    assert.equal(result.run_e2e, true, file)
    assert.deepEqual(
      result.node_matrix.map((e) => e.node),
      [22, 24, 26],
      file
    )
  }
})

test('ci-route: tests, lint and docs alone skip e2e but keep the full matrix', async () => {
  const routeCi = await loadRoute()
  const nonRuntime = [
    'packages/beacon-core/__tests__/Serializer.test.ts',
    'packages/beacon-wallet/vitest.config.mjs',
    'scripts/__tests__/ci-route.test.js',
    'scripts/lint-baseline.json',
    'eslint.config.mjs',
    'docs/logging.md'
  ]
  const result = routeCi({ eventName: 'pull_request', changedFiles: nonRuntime })
  assert.equal(result.run_e2e, false)
  assert.equal(result.node_matrix.length, 3)

  const mixed = routeCi({ eventName: 'pull_request', changedFiles: [...nonRuntime, '.nvmrc'] })
  assert.equal(mixed.run_e2e, true)
})
