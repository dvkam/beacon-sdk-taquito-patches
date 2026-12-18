// One Beacon client (dApp or wallet) in its own process, driven over IPC by run.mjs.
// A separate process per client keeps request attribution exact and lets a warm restart
// kill the dApp the way a page reload does, keeping only its persisted storage.
import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { installRecorder } from './recorder.mjs'

const [role, sdkRoot, relay, storageFile, origin] = process.argv.slice(2)
const require = createRequire(import.meta.url)

// Minimal Web Storage so the SDK's LocalStorage backend persists to a file between processes.
const store = new Map(existsSync(storageFile) ? JSON.parse(readFileSync(storageFile, 'utf8')) : [])
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => void store.set(key, String(value)),
  removeItem: (key) => void store.delete(key),
  clear: () => store.clear(),
  key: (index) => [...store.keys()][index] ?? null,
  get length() {
    return store.size
  }
}
const persist = () => writeFileSync(storageFile, JSON.stringify([...store]))

// A page without a document: enough for storage events, wake listeners and platform checks.
const page = new EventTarget()
Object.assign(page, {
  localStorage: globalThis.localStorage,
  navigator: globalThis.navigator,
  location: new URL(origin && origin !== 'none' ? origin : 'http://localhost:1234/'),
  open: () => null,
  postMessage: () => undefined,
  matchMedia: () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  })
})
globalThis.window = page

if (!process.env.WIRE_BENCH_DEBUG) {
  for (const method of [
    'log',
    'info',
    'debug',
    'warn',
    'error',
    'group',
    'groupCollapsed',
    'groupEnd',
    'time',
    'timeEnd'
  ]) {
    console[method] = () => undefined
  }
}

// Calibration captures keep shapes and sizes but not credentials.
function redact(who, record, exchange) {
  const secret = (value) => (typeof value === 'string' ? `<redacted:${value.length}>` : value)
  const requestHeaders = { ...exchange.requestHeaders }
  if (requestHeaders.authorization) {
    requestHeaders.authorization = secret(requestHeaders.authorization)
  }
  let { requestBody, responseBody } = exchange
  if (record.template === '/login' && record.method === 'POST') {
    const login = JSON.parse(requestBody)
    requestBody = JSON.stringify({ ...login, password: secret(login.password) })
    const response = JSON.parse(responseBody)
    responseBody = JSON.stringify({ ...response, access_token: secret(response.access_token) })
  }

  return { role: who, ...record, ...exchange, requestHeaders, requestBody, responseBody }
}

const recorder = installRecorder({
  rewrite:
    relay === 'live' ? undefined : (url) => `${relay}/${url.host}${url.pathname}${url.search}`,
  origin: origin && origin !== 'none' ? origin : undefined,
  capture: process.env.WIRE_BENCH_CAPTURE
    ? (record, exchange) =>
        appendFileSync(
          process.env.WIRE_BENCH_CAPTURE,
          JSON.stringify(redact(role, record, exchange)) + '\n'
        )
    : undefined
})

const send = (message) => process.send(message)
const load = (name) => require(path.join(sdkRoot, 'packages', name, 'dist', 'cjs', 'index.js'))
const core = load('beacon-core')
if (process.env.WIRE_BENCH_DEBUG) {
  core.setDebugEnabled(true)
}

const ACCOUNT = {
  address: 'tz1RAf7CZDoa5Z94RdE2VMwfrRWeyiNAXTrw',
  publicKey: '3b92229274683b338cf8b040cf91ac0f8e19e410f06eda5537ef077e718e0026'
}

let client
let lastDuration = 0

async function startDApp() {
  const { DAppClient, BeaconEvent } = load('beacon-dapp')
  client = new DAppClient({
    name: 'Wire Bench dApp',
    storage: new core.LocalStorage('dapp'),
    disableDefaultEvents: true,
    walletConnectOptions: { projectId: 'wire-bench' },
    eventHandlers: {
      [BeaconEvent.PAIR_INIT]: {
        handler: async (data) => {
          const pairing = await data.p2pPeerInfo
          send({ type: 'pairing', pairing, at: recorder.now() })
        }
      },
      [BeaconEvent.PAIR_SUCCESS]: {
        handler: async () => send({ type: 'paired', at: recorder.now() })
      }
    }
  })
}

async function startWallet() {
  const { WalletClient } = load('beacon-wallet')
  const { BeaconMessageType, PermissionScope } = load('beacon-types')
  client = new WalletClient({ name: 'Wire Bench Wallet', storage: new core.LocalStorage('wallet') })
  await client.init()
  await client.connect(async (message) => {
    let response
    if (message.type === BeaconMessageType.PermissionRequest) {
      response = {
        type: BeaconMessageType.PermissionResponse,
        id: message.id,
        network: message.network,
        scopes: [PermissionScope.OPERATION_REQUEST, PermissionScope.SIGN],
        publicKey: ACCOUNT.publicKey
      }
    } else if (message.type === BeaconMessageType.OperationRequest) {
      response = {
        type: BeaconMessageType.OperationResponse,
        id: message.id,
        transactionHash: 'onvsLP3JFZia2mzZKWaFuFkWg2L5p3BDUhzh5Kr6CiDDN3rtQ1D'
      }
    } else if (message.type === BeaconMessageType.SignPayloadRequest) {
      response = {
        type: BeaconMessageType.SignPayloadResponse,
        id: message.id,
        signingType: message.signingType,
        signature:
          'edsigtXomBKi5CTRf5cjATJWSyaRvhfYNHqSUGrn4SdbYRcGwQrUGjzEfQDTuqHhuA8b2d8NarZjz8TRf65WkpQmo423BtomS8Q'
      }
    }
    if (response) {
      await client.respond(response)
      send({ type: 'responded', request: message.type, at: recorder.now() })
    }
  })
}

const handlers = {
  async phase({ name }) {
    recorder.setPhase(name)
  },
  async start() {
    if (role === 'dapp') {
      await startDApp()
    } else {
      await startWallet()
    }
  },
  async requestPermissions() {
    const result = await client.requestPermissions()

    return { address: result.address }
  },
  async addPeer({ pairing }) {
    const peer = await new core.Serializer().deserialize(pairing)
    await client.addPeer(peer)
  },
  async requestOperation() {
    const account = await client.getActiveAccount()
    const result = await client.requestOperation({
      operationDetails: [{ kind: 'transaction', destination: account.address, amount: '1' }]
    })

    return { transactionHash: result.transactionHash }
  },
  async requestSignPayload() {
    const result = await client.requestSignPayload({
      signingType: 'micheline',
      payload:
        '05010000004254657a6f73205369676e6564204d6573736167653a207465737455726c20323032332d30322d30385431303a33363a31382e3435345a2048656c6c6f20576f726c64'
    })

    return { signature: result.signature }
  },
  async persist() {
    persist()
  },
  async records() {
    return { records: recorder.records }
  }
}

process.on('message', async ({ id, command, args }) => {
  const started = recorder.now()
  try {
    const result = await handlers[command](args ?? {})
    lastDuration = recorder.now() - started
    persist()
    send({ type: 'result', id, result: result ?? null, duration: lastDuration, at: recorder.now() })
  } catch (error) {
    send({ type: 'result', id, error: String(error?.stack ?? error), at: recorder.now() })
  }
})

process.on('unhandledRejection', () => undefined)
send({ type: 'ready' })
