// CPU cost of the per-message crypto and encoding steps in the Beacon P2P path.
//
//   node scripts/wire-bench/cpu-bench.mjs [--sdk <repo root with built dist>] [--rounds 7]
//
// Each case runs for a fixed number of iterations per round; the table reports the median
// microseconds per operation over the rounds with the min-max spread.
import { createRequire } from 'node:module'
import path from 'node:path'
import { parseArgs } from 'node:util'

const { values: args } = parseArgs({
  options: {
    sdk: { type: 'string', default: path.resolve(import.meta.dirname, '..', '..') },
    rounds: { type: 'string', default: '7' }
  }
})
const require = createRequire(import.meta.url)
const load = (name) => require(path.join(args.sdk, 'packages', name, 'dist', 'cjs', 'index.js'))
const utils = load('beacon-utils')
const core = load('beacon-core')

const self = await utils.getKeypairFromSeed('cpu-bench-self')
const peer = await utils.getKeypairFromSeed('cpu-bench-peer')
const peerHex = Buffer.from(peer.publicKey).toString('hex')

// A wallet's permission response and an operation request, as the SDK sends them.
const permissionResponse = {
  type: 'permission_response',
  version: '3',
  id: 'a6f43cb3-2f3c-4b12-8f6f-9b0a6f2d1c11',
  senderId: 'C8SY1x95cbUA',
  message: {
    type: 'permission_response',
    blockchainIdentifier: 'tezos',
    blockchainData: {
      appMetadata: { senderId: 'C8SY1x95cbUA', name: 'Wire Bench Wallet' },
      scopes: ['operation_request', 'sign'],
      accounts: [
        {
          accountId: 'WGNeijGkd5o3sLyx1vG',
          network: { type: 'mainnet' },
          publicKey: 'edpku6TbQcpamALxnMn6hddsynwG9zdMD6DoetbrCyEtKhHFMTDj8k',
          address: 'tz1RAf7CZDoa5Z94RdE2VMwfrRWeyiNAXTrw'
        }
      ]
    }
  }
}
const serializer = new core.Serializer()
const serialized = await serializer.serialize(permissionResponse)
const client = new (class extends core.CommunicationClient {
  client() {
    return this.createCryptoBoxClient(peerHex, self)
  }
  server() {
    return this.createCryptoBoxServer(peerHex, self)
  }
})(self)
const shared = await client.client()
const encrypted = await utils.encryptCryptoboxPayload(serialized, shared.send)
const sealed = Buffer.from(await utils.sealCryptobox(serialized, peer.publicKey), 'hex')

const cases = {
  'Serializer.serialize (permission response)': [
    500,
    () => serializer.serialize(permissionResponse)
  ],
  'Serializer.deserialize (permission response)': [500, () => serializer.deserialize(serialized)],
  'createCryptoBoxClient (key conversion + X25519)': [200, () => client.client()],
  'createCryptoBoxServer (key conversion + X25519)': [200, () => client.server()],
  'encryptCryptoboxPayload (serialized message)': [
    500,
    () => utils.encryptCryptoboxPayload(serialized, shared.send)
  ],
  'decryptCryptoboxPayload (serialized message)': [
    500,
    () => utils.decryptCryptoboxPayload(Buffer.from(encrypted, 'hex'), shared.send)
  ],
  'sealCryptobox (pairing response)': [100, () => utils.sealCryptobox(serialized, peer.publicKey)],
  'openCryptobox (pairing response)': [
    100,
    () => utils.openCryptobox(sealed, peer.publicKey, peer.secretKey)
  ],
  'getHexHash (public key)': [2000, () => utils.getHexHash(Buffer.from(peer.publicKey))],
  'getSenderId (public key)': [2000, () => core.getSenderId(peerHex)],
  getKeypairFromSeed: [100, () => utils.getKeypairFromSeed('cpu-bench-seed')]
}

const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1]
console.log(`Node ${process.version}, ${args.rounds} rounds\n`)
console.log('| Operation | µs/op median [min–max] |')
console.log('|---|---|')
for (const [name, [iterations, run]] of Object.entries(cases)) {
  for (let warm = 0; warm < Math.min(iterations, 50); warm++) {
    await run()
  }
  const rounds = []
  for (let round = 0; round < Number(args.rounds); round++) {
    const start = process.hrtime.bigint()
    for (let index = 0; index < iterations; index++) {
      await run()
    }
    rounds.push(Number(process.hrtime.bigint() - start) / 1000 / iterations)
  }
  const fmt = (value) => value.toFixed(value < 10 ? 2 : 0)
  console.log(
    `| ${name} | ${fmt(median(rounds))} [${fmt(Math.min(...rounds))}–${fmt(Math.max(...rounds))}] |`
  )
}
