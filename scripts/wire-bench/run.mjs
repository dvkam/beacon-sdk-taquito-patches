// Beacon wire benchmark.
//
//   node scripts/wire-bench/run.mjs [--sdk <repo root with built dist>] [--runs 5]
//        [--idle 300] [--origin http://localhost:1234 | none] [--relay fake|live]
//        [--out results.json]
//
// Runs a dApp (DAppClient) and a wallet (WalletClient) in separate Node processes against a
// fake Synapse relay (default) and records every relay request per flow phase.
// --relay live talks to the public relays: one pass, throwaway keys, never in a loop.
import { fork } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { startFakeRelay } from './fake-relay.mjs'

const { values: args } = parseArgs({
  options: {
    sdk: { type: 'string', default: path.resolve(import.meta.dirname, '..', '..') },
    runs: { type: 'string', default: '5' },
    idle: { type: 'string', default: '300' },
    origin: { type: 'string', default: 'http://localhost:1234' },
    relay: { type: 'string', default: 'fake' },
    window: { type: 'string', default: '10' },
    out: { type: 'string' },
    label: { type: 'string', default: '' }
  }
})
if (args.relay === 'live' && Number(args.runs) !== 1) {
  throw new Error('--relay live is limited to a single run')
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class Client {
  constructor(role, relayUrl, storageFile) {
    this.role = role
    this.events = []
    this.waiters = []
    this.pending = new Map()
    this.nextId = 0
    this.child = fork(
      path.join(import.meta.dirname, 'client.mjs'),
      [role, args.sdk, relayUrl, storageFile, args.origin],
      { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }
    )
    this.ready = this.waitFor('ready')
    this.child.on('message', (message) => {
      if (message.type === 'result') {
        const pending = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (message.error) {
          pending.reject(new Error(`${role}: ${message.error}`))
        } else {
          pending.resolve(message)
        }

        return
      }
      this.events.push(message)
      this.waiters = this.waiters.filter(({ type, resolve }) => {
        if (type === message.type) {
          resolve(message)

          return false
        }

        return true
      })
    })
  }

  waitFor(type) {
    const seen = this.events.find((event) => event.type === type && !event.consumed)
    if (seen) {
      seen.consumed = true

      return Promise.resolve(seen)
    }

    return new Promise((resolve) =>
      this.waiters.push({
        type,
        resolve: (event) => {
          event.consumed = true
          resolve(event)
        }
      })
    )
  }

  call(command, commandArgs) {
    const id = this.nextId++
    const result = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
    this.child.send({ id, command, args: commandArgs })

    return result
  }

  async phase(name) {
    await this.call('phase', { name })
  }

  async records() {
    return (await this.call('records')).result.records
  }

  kill() {
    this.child.kill('SIGKILL')
  }
}

async function runOnce(index) {
  const directory = mkdtempSync(path.join(tmpdir(), 'wire-bench-'))
  const relay = args.relay === 'live' ? undefined : await startFakeRelay()
  const relayUrl = relay ? relay.url : 'live'
  const timings = {}
  const records = { dapp: [], wallet: [] }
  let dapp = new Client('dapp', relayUrl, path.join(directory, 'dapp.json'))
  const wallet = new Client('wallet', relayUrl, path.join(directory, 'wallet.json'))
  const phase = async (name) => Promise.all([dapp.phase(name), wallet.phase(name)])
  // DAppClient allows two requests per five seconds.
  const gap = async () => {
    await phase('gap')
    await sleep(5200)
  }
  const timed = async (name, action) => {
    await phase(name)
    const start = performance.now()
    const result = await action()
    timings[name] = performance.now() - start

    return result
  }
  try {
    await Promise.all([dapp.ready, wallet.ready])

    await timed('wallet-start', () => wallet.call('start'))

    await phase('dapp-cold-start')
    await dapp.call('start')
    const permission = dapp.call('requestPermissions')
    permission.catch(() => undefined)
    const started = performance.now()
    const { pairing } = await dapp.waitFor('pairing')
    timings['dapp-cold-start'] = performance.now() - started

    await timed('pairing', async () => {
      await wallet.call('addPeer', { pairing })
      await dapp.waitFor('paired')
    })
    await timed('permission', () => permission)
    await gap()
    await timed('operation', () => dapp.call('requestOperation'))
    await gap()
    await timed('sign-payload', () => dapp.call('requestSignPayload'))
    await timed('idle', () => sleep(Number(args.idle) * 1000))

    await phase('warm-restart')
    await dapp.call('persist')
    records.dapp.push(...(await dapp.records()))
    dapp.kill()
    const restartStart = performance.now()
    dapp = new Client('dapp', relayUrl, path.join(directory, 'dapp.json'))
    await dapp.ready
    await dapp.phase('warm-restart')
    const restarted = await dapp.call('start')
    const firstRequest = await dapp.call('requestOperation')
    timings['warm-restart'] = restarted.duration + firstRequest.duration
    timings['warm-restart-process'] = performance.now() - restartStart

    if (relay) {
      await phase('sync-drop')
      relay.dropSyncs()
      await sleep(Number(args.window) * 1000)
      await timed('sync-drop-check', () => dapp.call('requestSignPayload'))

      await phase('token-expiry')
      relay.expireTokens()
      relay.dropSyncs()
      await sleep(Number(args.window) * 1000)
      await timed('token-expiry-check', () => dapp.call('requestSignPayload'))
    }
    await phase('done')
    records.dapp.push(...(await dapp.records()))
    records.wallet.push(...(await wallet.records()))
  } finally {
    dapp.kill()
    wallet.kill()
    await relay?.close()
    rmSync(directory, { recursive: true, force: true })
  }
  process.stderr.write(
    `run ${index + 1}: ${JSON.stringify(Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, Math.round(v)])))}\n`
  )

  return { timings, records }
}

const runs = []
for (let index = 0; index < Number(args.runs); index++) {
  runs.push(await runOnce(index))
}
const result = {
  label: args.label,
  sdk: args.sdk,
  idleSeconds: Number(args.idle),
  origin: args.origin,
  relay: args.relay,
  runs
}
if (args.out) {
  writeFileSync(args.out, JSON.stringify(result))
} else {
  process.stdout.write(JSON.stringify(result))
}
process.exit(0)
