// Summarise run.mjs results as Markdown.
//
//   node scripts/wire-bench/report.mjs base.json                 one result set
//   node scripts/wire-bench/report.mjs base.json candidate.json  before/after
//   node scripts/wire-bench/report.mjs a1.json,a2.json b1.json,b2.json  merged runs
import { readFileSync } from 'node:fs'

const PHASES = [
  'wallet-start',
  'dapp-cold-start',
  'pairing',
  'permission',
  'gap',
  'operation',
  'sign-payload',
  'idle',
  'warm-restart',
  'sync-drop',
  'sync-drop-check',
  'token-expiry',
  'token-expiry-check'
]

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1

  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}
const spread = (values) =>
  `${fmt(median(values))} [${fmt(Math.min(...values))}–${fmt(Math.max(...values))}]`
const fmt = (value) => (Number.isInteger(value) ? String(value) : value.toFixed(0))
const kb = (bytes) => (bytes / 1000).toFixed(1)
const up = (record) => record.requestBytes
const down = (record) => record.responseHeaderBytes + record.responseWireBytes
// Browsers reach the relays over HTTP/2. With a warm HPACK table a /sync exchange with the
// Cloudflare header set measured about 190 bytes of request and 260 bytes of response framing
// and headers (node:http2, browser default request headers included). The estimate keeps the
// bodies and replaces the HTTP/1.1 header bytes with those constants.
const h2 = (record) => 190 + record.requestBodyBytes + 260 + record.responseWireBytes
// A new TLS 1.3 connection to a relay read 3,880 and wrote 1,662 bytes (openssl s_client,
// beacon-node-1.octez.io). Each client process opens one connection per relay host it contacts.
const TLS_HANDSHAKE_BYTES = 3880 + 1662
const RESTARTED = new Set([
  'warm-restart',
  'sync-drop',
  'sync-drop-check',
  'token-expiry',
  'token-expiry-check',
  'done'
])
const handshakes = (run) => {
  const hosts = (records) => new Set(records.map((record) => record.host)).size

  return (
    hosts(run.records.wallet) +
    hosts(run.records.dapp.filter((record) => !RESTARTED.has(record.phase))) +
    hosts(run.records.dapp.filter((record) => RESTARTED.has(record.phase)))
  )
}

/** Load one result file, or several joined with commas (alternating single-run invocations). */
function load(spec) {
  const [first, ...rest] = spec.split(',').map((file) => JSON.parse(readFileSync(file, 'utf8')))
  for (const data of rest) {
    first.runs.push(...data.runs)
  }
  first.file = spec

  return first
}

/** Per run, per phase: counts and bytes for both clients. */
function phaseTotals(run) {
  const totals = {}
  for (const role of ['dapp', 'wallet']) {
    for (const record of run.records[role]) {
      const phase = record.phase
      const entry = (totals[phase] ??= {
        requests: 0,
        preflights: 0,
        up: 0,
        down: 0,
        decoded: 0,
        h2: 0,
        dapp: 0,
        wallet: 0
      })
      entry.requests++
      entry[role]++
      entry.preflights += record.preflight ? 1 : 0
      entry.up += up(record)
      entry.down += down(record)
      entry.decoded += record.responseBodyBytes
      entry.h2 += h2(record)
    }
  }

  return totals
}

function suiteTotals(run) {
  const all = [...run.records.dapp, ...run.records.wallet]

  return {
    requests: all.length,
    preflights: all.filter((record) => record.preflight).length,
    up: all.reduce((sum, record) => sum + up(record), 0),
    down: all.reduce((sum, record) => sum + down(record), 0),
    bodies: all.reduce(
      (sum, record) => sum + record.requestBodyBytes + record.responseWireBytes,
      0
    ),
    decoded: all.reduce((sum, record) => sum + record.responseBodyBytes, 0),
    h2: all.reduce((sum, record) => sum + h2(record), 0),
    handshakes: handshakes(run)
  }
}

function phaseTable(data) {
  const perRun = data.runs.map(phaseTotals)
  const lines = [
    '| Phase | Requests (dApp/wallet) | of which preflight | Up kB | Down kB | Total kB | HTTP/2 est. kB | Decoded body kB | Wall ms median [min–max] |',
    '|---|---|---|---|---|---|---|---|---|'
  ]
  for (const phase of PHASES) {
    const values = perRun.map((totals) => totals[phase]).filter(Boolean)
    if (values.length === 0) {
      continue
    }
    const pick = (key) => median(values.map((value) => value[key]))
    const timings = data.runs
      .map((run) => run.timings[phase])
      .filter((value) => value !== undefined)
    lines.push(
      `| ${phase} | ${pick('requests')} (${pick('dapp')}/${pick('wallet')}) | ${pick('preflights')} | ${kb(pick('up'))} | ${kb(pick('down'))} | ${kb(pick('up') + pick('down'))} | ${kb(pick('h2'))} | ${kb(pick('decoded'))} | ${timings.length ? spread(timings) : '–'} |`
    )
  }
  const suites = data.runs.map(suiteTotals)
  const pick = (key) => median(suites.map((suite) => suite[key]))
  lines.push(
    `| **suite** | **${pick('requests')}** | ${pick('preflights')} | ${kb(pick('up'))} | ${kb(pick('down'))} | **${kb(pick('up') + pick('down'))}** | ${kb(pick('h2'))} | ${kb(pick('decoded'))} | |`
  )
  lines.push(
    '',
    `TLS handshakes (estimate, ${kb(TLS_HANDSHAKE_BYTES)} kB each): ${pick('handshakes')}, ${kb(pick('handshakes') * TLS_HANDSHAKE_BYTES)} kB. HTTP/2 + TLS estimate: ${kb(pick('h2') + pick('handshakes') * TLS_HANDSHAKE_BYTES)} kB.`
  )

  return lines.join('\n')
}

function endpointTable(data) {
  const run = data.runs[0]
  const rows = new Map()
  for (const record of [...run.records.dapp, ...run.records.wallet]) {
    const key = `${record.method} ${record.template}`
    const row = rows.get(key) ?? { count: 0, up: 0, down: 0, decoded: 0, filter: 0 }
    row.count++
    row.up += up(record)
    row.down += down(record)
    row.decoded += record.responseBodyBytes
    row.filter += record.filter ? 1 : 0
    rows.set(key, row)
  }
  const total = [...rows.values()].reduce((sum, row) => sum + row.up + row.down, 0)
  const lines = [
    '| Request | Count | Up kB | Down kB | Share of total | Decoded kB | with `filter` |',
    '|---|---|---|---|---|---|---|'
  ]
  for (const [key, row] of [...rows].sort((a, b) => b[1].up + b[1].down - (a[1].up + a[1].down))) {
    lines.push(
      `| ${key} | ${row.count} | ${kb(row.up)} | ${kb(row.down)} | ${(((row.up + row.down) / total) * 100).toFixed(1)}% | ${kb(row.decoded)} | ${row.filter} |`
    )
  }

  return lines.join('\n')
}

function syncTable(data) {
  const run = data.runs[0]
  const parts = {}
  let decoded = 0
  for (const record of [...run.records.dapp, ...run.records.wallet]) {
    if (!record.sync) {
      continue
    }
    decoded += record.responseBodyBytes
    for (const [key, value] of Object.entries(record.sync)) {
      parts[key] = (parts[key] ?? 0) + value
    }
  }
  const lines = ['| /sync body part (decoded) | Bytes | Share |', '|---|---|---|']
  for (const [key, value] of Object.entries(parts).sort((a, b) => b[1] - a[1])) {
    lines.push(`| ${key} | ${value} | ${((value / decoded) * 100).toFixed(1)}% |`)
  }
  lines.push(`| all /sync bodies | ${decoded} | 100% |`)

  return lines.join('\n')
}

function idleTable(data) {
  const minutes = data.idleSeconds / 60
  const lines = ['| Client | Requests/min | Up B/min | Down B/min |', '|---|---|---|---|']
  for (const role of ['dapp', 'wallet']) {
    const values = data.runs.map((run) => {
      const records = run.records[role].filter((record) => record.phase === 'idle')

      return {
        requests: records.length / minutes,
        up: records.reduce((sum, record) => sum + up(record), 0) / minutes,
        down: records.reduce((sum, record) => sum + down(record), 0) / minutes
      }
    })
    lines.push(
      `| ${role} | ${median(values.map((v) => v.requests)).toFixed(1)} | ${fmt(median(values.map((v) => v.up)))} | ${fmt(median(values.map((v) => v.down)))} |`
    )
  }

  return lines.join('\n')
}

function compare(base, candidate) {
  const baseRuns = base.runs.map(phaseTotals)
  const candidateRuns = candidate.runs.map(phaseTotals)
  const lines = [
    `| Phase | Requests ${base.label || 'base'} → ${candidate.label || 'candidate'} | Total kB | Δ bytes | HTTP/2 est. kB | Δ | Wall ms median [min–max] |`,
    '|---|---|---|---|---|---|---|'
  ]
  const row = (name, b, c, bt, ct) => {
    const percent = (before, after) =>
      before ? `${(((after - before) / before) * 100).toFixed(1)}%` : '–'
    lines.push(
      `| ${name} | ${b.requests} → ${c.requests} | ${kb(b.total)} → ${kb(c.total)} | ${percent(b.total, c.total)} | ${kb(b.h2)} → ${kb(c.h2)} | ${percent(b.h2, c.h2)} | ${bt.length ? `${spread(bt)} → ${spread(ct)}` : ''} |`
    )
  }
  const summarize = (runs, phase) => {
    const values = runs.map((totals) => totals[phase]).filter(Boolean)

    return {
      requests: values.length ? median(values.map((value) => value.requests)) : 0,
      total: values.length ? median(values.map((value) => value.up + value.down)) : 0,
      h2: values.length ? median(values.map((value) => value.h2)) : 0
    }
  }
  for (const phase of PHASES) {
    const b = summarize(baseRuns, phase)
    const c = summarize(candidateRuns, phase)
    if (!b.requests && !c.requests) {
      continue
    }
    row(
      phase,
      b,
      c,
      base.runs.map((run) => run.timings[phase]).filter((value) => value !== undefined),
      candidate.runs.map((run) => run.timings[phase]).filter((value) => value !== undefined)
    )
  }
  const suite = (data) => {
    const totals = data.runs.map(suiteTotals)

    return {
      requests: median(totals.map((total) => total.requests)),
      total: median(totals.map((total) => total.up + total.down)),
      h2: median(totals.map((total) => total.h2))
    }
  }
  row('**suite**', suite(base), suite(candidate), [], [])
  const tls = (data) => {
    const totals = data.runs.map(suiteTotals)
    const count = median(totals.map((total) => total.handshakes))
    const h2Total = median(totals.map((total) => total.h2 + total.handshakes * TLS_HANDSHAKE_BYTES))

    return { count, h2Total }
  }
  const [b, c] = [tls(base), tls(candidate)]
  lines.push(
    '',
    `TLS handshakes (estimate): ${b.count} → ${c.count}. HTTP/2 + TLS estimate: ${kb(b.h2Total)} → ${kb(c.h2Total)} kB (${(((c.h2Total - b.h2Total) / b.h2Total) * 100).toFixed(1)}%).`
  )

  return lines.join('\n')
}

const [first, second] = process.argv.slice(2).map(load)
if (second) {
  console.log(compare(first, second))
} else {
  console.log(
    `### ${first.label || first.file}: ${first.runs.length} runs, idle ${first.idleSeconds}s, origin ${first.origin}\n`
  )
  console.log(phaseTable(first))
  console.log('\n#### Requests by endpoint (run 1)\n')
  console.log(endpointTable(first))
  console.log('\n#### /sync bodies (run 1)\n')
  console.log(syncTable(first))
  console.log('\n#### Idle long-poll\n')
  console.log(idleTable(first))
}
