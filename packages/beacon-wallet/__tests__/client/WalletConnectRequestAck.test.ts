import { LocalStorage, Serializer } from '@ecadlabs/beacon-core'
import {
  BeaconMessageType,
  NetworkType,
  SigningType,
  type OperationRequestOutput,
  type PermissionRequestOutput,
  type SignPayloadRequestOutput
} from '@ecadlabs/beacon-types'
import type { SessionTypes } from '@walletconnect/types'
import { WalletClient } from '../../src/client/WalletClient'
import type { WalletRequestOutputMessage } from '../../src/types/WalletRequestOutputMessage'
import { WalletConnectCommunicationClient } from '../../../beacon-transport-walletconnect/src/communication-client/WalletConnectCommunicationClient'
import {
  mockRemote,
  mockHandlers,
  resetWire,
  installLocalChannel
} from '../../../beacon-transport-walletconnect/__tests__/helpers/controlled-sign-client'

const dappPublicKey = '11'.repeat(32)
const walletPublicKey = 'edpkuSLWfVU1Vq7Jg9FucPyKmma6otcMHac9zG4oU1KMHSTBpJuGQ2'
type Handler = (event: unknown) => void | Promise<void>
type RpcReply = { id: number; result?: unknown; error?: unknown }
type SessionEvent = {
  id: number
  topic: string
  params: { chainId: string; event: { name: string; data: Record<string, unknown> } }
}
let handlers: Map<string, Set<Handler>>
let walletSession: SessionTypes.Struct
let replies: Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>
let nextId: number
// Wallet ACK events are held here; each test decides when the dApp receives them.
let walletEvents: SessionEvent[]

async function trigger(name: string, event: unknown) {
  for (const handler of handlers.get(name) ?? []) {
    await handler(event)
  }
}

// The wallet SignClient answers the dApp's controlled SignClient requests.
const walletWire = {
  on(name: string, handler: Handler) {
    const list = handlers.get(name) ?? new Set<Handler>()
    list.add(handler)
    handlers.set(name, list)
  },
  off(name: string, handler: Handler) {
    handlers.get(name)?.delete(handler)
  },
  session: { get: () => walletSession, getAll: () => [walletSession] },
  approve: vi.fn(async ({ namespaces, sessionProperties }) => {
    walletSession = {
      ...mockRemote.session.get(),
      namespaces,
      sessionProperties,
      peer: { ...mockRemote.session.get().peer, publicKey: dappPublicKey }
    }
    Object.assign(mockRemote.session.get(), { namespaces, sessionProperties })
    return { topic: 'current', acknowledged: async () => walletSession }
  }),
  reject: vi.fn(async () => {}),
  pair: vi.fn(async () => {}),
  respond: vi.fn(async ({ response }: { response: RpcReply }) => {
    const reply = replies.get(response.id)
    if (!reply) {
      throw new Error('Unknown wire request')
    }
    if (response.error !== undefined) {
      reply.reject(response.error)
    } else {
      reply.resolve(response.result)
    }
  }),
  emit: vi.fn(async ({ topic, event, chainId }) => {
    walletEvents.push({ id: nextId++, topic, params: { event, chainId } })
  }),
  update: vi.fn(async () => ({ acknowledged: async () => {} })),
  disconnect: vi.fn(async () => {}),
  core: {
    relayer: { transportOpen: vi.fn(async () => {}), transportClose: vi.fn(async () => {}) }
  }
}

// esbuild does not inline const enums from built dependencies. Load the source enum.
vi.mock('@ecadlabs/beacon-core', async (original) => ({
  ...(await original<typeof import('@ecadlabs/beacon-core')>()),
  ...(await vi.importActual<
    typeof import('../../../beacon-core/src/transports/clients/ClientEvents')
  >('../../../beacon-core/src/transports/clients/ClientEvents'))
}))
vi.mock('@walletconnect/sign-client', () => ({ default: { init: async () => mockRemote } }))
vi.mock('@ecadlabs/beacon-transport-walletconnect', async (original) => ({
  ...(await original<typeof import('@ecadlabs/beacon-transport-walletconnect')>()),
  initWalletConnectSignClient: async () => walletWire
}))

describe('WalletConnect request ACKs across the wallet and dApp adapters', () => {
  installLocalChannel()
  const serializer = new Serializer()
  let wallet: WalletClient
  let dapp: WalletConnectCommunicationClient
  let requests: WalletRequestOutputMessage[]
  let responses: Array<Record<string, unknown>>

  beforeEach(async () => {
    localStorage.clear()
    vi.clearAllMocks()
    resetWire()
    handlers = new Map()
    replies = new Map()
    nextId = 100
    walletEvents = []
    wallet = new WalletClient({
      name: 'ack-wallet',
      storage: new LocalStorage(),
      walletConnectOptions: { projectId: 'offline' }
    })
    requests = []
    responses = []
    await wallet.init()
    await wallet.connect((message) => {
      requests.push(message)
    })
    await trigger('session_proposal', {
      id: 1,
      params: {
        proposer: { publicKey: dappPublicKey, metadata: { name: 'dApp', url: '', icons: [] } },
        requiredNamespaces: {
          tezos: {
            chains: ['tezos:mainnet'],
            methods: ['tezos_getAccounts', 'tezos_send', 'tezos_sign'],
            events: []
          }
        },
        optionalNamespaces: {
          tezos: { chains: ['tezos:mainnet'], methods: [], events: ['requestAcknowledged'] }
        },
        sessionProperties: { beacon_sdk_version: 'test', beacon_request_ack: '1' }
      }
    })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    await wallet.respondPermission(requests[0] as PermissionRequestOutput, {
      publicKey: walletPublicKey
    })
    requests = []
    mockRemote.request.mockImplementation((input) => {
      const reply = Promise.withResolvers<unknown>()
      const id = nextId++
      replies.set(id, reply)
      void trigger('session_request', {
        id,
        topic: input.topic,
        params: { chainId: 'tezos:mainnet', request: input.request }
      }).catch(reply.reject)
      return reply.promise as never
    })
    dapp = new WalletConnectCommunicationClient(
      { network: NetworkType.MAINNET, opts: { projectId: 'offline' } },
      async () => true
    )
    await dapp.init()
    await dapp.listenForEncryptedMessage('wallet-key', async (encoded) => {
      responses.push((await serializer.deserialize(encoded)) as unknown as Record<string, unknown>)
    })
  })

  afterEach(async () => {
    await dapp?.close()
    await wallet?.destroy()
    vi.restoreAllMocks()
  })

  async function send(id: string, kind: 'sign' | 'operation') {
    const type =
      kind === 'sign' ? BeaconMessageType.SignPayloadRequest : BeaconMessageType.OperationRequest
    await dapp.sendMessage(
      await serializer.serialize({
        id,
        version: '2',
        senderId: 'dapp',
        ...(kind === 'sign'
          ? { type, signingType: SigningType.RAW, payload: 'aa' }
          : { type, network: { type: NetworkType.MAINNET }, operationDetails: [] })
      })
    )
    await vi.waitFor(() =>
      expect(requests.some((request) => 'type' in request && request.type === type)).toBe(true)
    )
  }

  const deliverAck = (event: SessionEvent) => mockHandlers.get('session_event')?.(event)

  it('correlates concurrent wallet ACKs to the original dApp requests once', async () => {
    await send('original-sign', 'sign')
    await send('original-operation', 'operation')
    await vi.waitFor(() => expect(walletEvents).toHaveLength(2))
    // The wallet application sees its own Beacon IDs, not the dApp's.
    expect(requests.map((request) => request.id)).not.toContain('original-sign')

    for (const event of [...walletEvents].reverse()) {
      deliverAck(event)
      deliverAck(event)
    }
    await vi.waitFor(() => expect(responses).toHaveLength(2))
    expect(responses.map(({ id, type }) => ({ id, type }))).toEqual([
      { id: 'original-operation', type: BeaconMessageType.Acknowledge },
      { id: 'original-sign', type: BeaconMessageType.Acknowledge }
    ])

    const signing = requests.find(
      (request) => 'type' in request && request.type === BeaconMessageType.SignPayloadRequest
    ) as SignPayloadRequestOutput
    const operation = requests.find(
      (request) => 'type' in request && request.type === BeaconMessageType.OperationRequest
    ) as OperationRequestOutput
    await wallet.respondSignPayload(signing, 'signature')
    await wallet.respondOperation(operation, 'operation-hash')
    await vi.waitFor(() => expect(responses).toHaveLength(4))

    // ACKs that arrive after the responses belong to completed requests.
    for (const event of walletEvents) {
      deliverAck(event)
    }
    await Promise.resolve()
    expect(responses).toHaveLength(4)
  })

  it('ignores an ACK from an earlier request that reused the same ID', async () => {
    await send('reused', 'sign')
    await vi.waitFor(() => expect(walletEvents).toHaveLength(1))
    const earlier = walletEvents[0]
    dapp.cancelRequest('reused')
    requests = []
    await send('reused', 'sign')
    await vi.waitFor(() => expect(walletEvents).toHaveLength(2))

    deliverAck(earlier)
    deliverAck({ ...walletEvents[1], topic: 'other-topic' })
    await Promise.resolve()
    expect(responses).toEqual([])

    deliverAck(walletEvents[1])
    await vi.waitFor(() =>
      expect(responses).toEqual([
        expect.objectContaining({ id: 'reused', type: BeaconMessageType.Acknowledge })
      ])
    )
  })
})
