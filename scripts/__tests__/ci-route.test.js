const test = require('node:test')
const assert = require('node:assert/strict')

test('ci-route: docs-only PR runs primary Node 24 and skips e2e', async () => {
  const { routeCi } = await import('../ci-route.mjs')
  const res = routeCi({
    eventName: 'pull_request',
    changedFiles: ['README.md', 'docs/guide.md']
  })
  assert.equal(res.run_build_and_unit, true)
  assert.equal(res.run_e2e, false)
  assert.equal(res.run_e2e_ui, false)
  assert.deepEqual(
    res.node_matrix.map((e) => e.node),
    [24]
  )
})

test('ci-route: runtime non-UI PR runs full Node matrix and e2e smoke without e2e:ui', async () => {
  const { routeCi } = await import('../ci-route.mjs')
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
  const { routeCi } = await import('../ci-route.mjs')
  const res = routeCi({
    eventName: 'pull_request',
    changedFiles: ['packages/beacon-ui/src/components/alert/index.tsx']
  })
  assert.equal(res.run_e2e, true)
  assert.equal(res.run_e2e_ui, true)
})

test('ci-route: examples, static server, and webpack config trigger e2e + e2e:ui', async () => {
  const { routeCi } = await import('../ci-route.mjs')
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
  const { routeCi } = await import('../ci-route.mjs')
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
