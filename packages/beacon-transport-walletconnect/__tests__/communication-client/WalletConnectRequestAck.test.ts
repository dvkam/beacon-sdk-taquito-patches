import { Serializer } from '@ecadlabs/beacon-core'
import {
  BeaconErrorType,
  BeaconMessageType,
  NetworkType,
  SigningType
} from '@ecadlabs/beacon-types'
import { WalletConnectCommunicationClient } from '../../src/communication-client/WalletConnectCommunicationClient'
import {
  mockRemote,
  mockRequests,
  mockHandlers,
  resetWire,
  restoreSession,
  holdPings,
  flush,
  installLocalChannel
} from '../helpers/controlled-sign-client'

// Holds the ACK token allocation so a test can change the session before the request is sent.
const tokens = vi.hoisted(() => ({
  hold: false,
  entered: false,
  pending: Promise.withResolvers<string>()
}))
vi.mock('@ecadlabs/beacon-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ecadlabs/beacon-utils')>()
  return {
    ...actual,
    generateGUID: vi.fn(() => {
      if (tokens.hold) {
        tokens.entered = true
        return tokens.pending.promise
      }
      return actual.generateGUID()
    })
  }
})
// esbuild does not inline const enums from built dependencies. Load the source enum.
vi.mock('@ecadlabs/beacon-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ecadlabs/beacon-core')>()),
  ...(await vi.importActual<
    typeof import('../../../beacon-core/src/transports/clients/ClientEvents')
  >('../../../beacon-core/src/transports/clients/ClientEvents'))
}))
vi.mock('@walletconnect/sign-client', () => ({ default: { init: async () => mockRemote } }))
vi.mock('@walletconnect/utils', () => ({
  getSdkError: () => ({ code: 6000, message: 'User disconnected.' })
}))

type Kind = 'sign' | 'operation'

describe('WalletConnect correlated request ACKs', () => {
  installLocalChannel()
  const serializer = new Serializer()
  let client: WalletConnectCommunicationClient
  let responses: unknown[]

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    resetWire()
    tokens.hold = false
    tokens.entered = false
    tokens.pending = Promise.withResolvers<string>()
    responses = []
    client = new WalletConnectCommunicationClient(
      { network: NetworkType.MAINNET, opts: { projectId: 'offline' } },
      async () => true
    )
    await client.init()
    await listen()
    holdPings()
  })

  afterEach(async () => {
    tokens.hold = false
    tokens.pending.resolve('cleanup-token')
    await client.close()
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  async function listen() {
    await client.listenForEncryptedMessage('wallet', (encoded) => {
      void serializer.deserialize(encoded).then((response) => {
        responses.push(response)
      })
    })
  }

  function message(id: string, kind: Kind) {
    return kind === 'sign'
      ? {
          id,
          type: BeaconMessageType.SignPayloadRequest,
          signingType: SigningType.RAW,
          payload: id
        }
      : {
          id,
          type: BeaconMessageType.OperationRequest,
          network: { type: NetworkType.MAINNET },
          operationDetails: []
        }
  }

  async function send(id: string, kind: Kind) {
    await client.sendMessage(
      await serializer.serialize({ version: '2', senderId: 'dapp', ...message(id, kind) })
    )
    await flush()
  }

  function acceptAcks() {
    const current = mockRemote.session.get()
    current.sessionProperties = { ...current.sessionProperties, beacon_request_ack_accepted: '1' }
  }

  function ack(topic: string, data: unknown, chainId = 'tezos:mainnet') {
    mockHandlers.get('session_event')?.({
      id: 1,
      topic,
      params: { chainId, event: { name: 'requestAcknowledged', data } }
    })
  }

  const acknowledged = (id: string) => ({
    id,
    type: BeaconMessageType.Acknowledge,
    version: '2',
    senderId: 'current'
  })

  it.each([
    ['no acceptance', undefined, ['requestAcknowledged']],
    ['another version', '2', ['requestAcknowledged']],
    ['no granted event', '1', []]
  ])('keeps legacy request parameters with %s', async (_label, version, events) => {
    const current = mockRemote.session.get()
    current.sessionProperties = {
      ...current.sessionProperties,
      ...(version ? { beacon_request_ack_accepted: version } : {})
    }
    current.namespaces.tezos.events = events
    await send('legacy', 'sign')
    expect(mockRequests[0].input.request.params).not.toHaveProperty('beaconRequest')
  })

  it('keeps legacy parameters when the wallet only copies the offered property', async () => {
    const current = mockRemote.session.get()
    current.sessionProperties = { ...current.sessionProperties, beacon_request_ack: '1' }
    await send('copy-only', 'operation')
    expect(Object.keys(mockRequests[0].input.request.params as object).sort()).toEqual([
      'account',
      'operations'
    ])
  })

  it.each(['sign', 'operation'] as const)(
    'correlates a %s ACK on a restored session that accepted the convention',
    async (kind) => {
      await client.close()
      restoreSession('current')
      acceptAcks()
      await client.init()
      await listen()
      holdPings()
      await send('restored', kind)
      const params = mockRequests[0].input.request.params as { beaconRequest: unknown }
      expect(params.beaconRequest).toEqual({
        version: 1,
        id: 'restored',
        token: expect.any(String)
      })

      ack('current', params.beaconRequest)
      ack('current', params.beaconRequest)
      await flush()

      expect(responses).toEqual([acknowledged('restored')])
    }
  )

  it('accepts an ACK the wallet emits before SignClient.request returns', async () => {
    acceptAcks()
    const request = mockRemote.request.getMockImplementation()
    if (!request) throw new Error('Missing controlled request implementation')
    mockRemote.request.mockImplementationOnce((input) => {
      const result = request(input)
      ack('current', (input.request.params as { beaconRequest: unknown }).beaconRequest)
      return result
    })
    await send('sync', 'sign')
    expect(responses).toEqual([acknowledged('sync')])
  })

  it('ignores ACKs with another token, topic, chain or request ID', async () => {
    acceptAcks()
    await send('owned', 'sign')
    const params = mockRequests[0].input.request.params as {
      beaconRequest: { version: 1; id: string; token: string }
    }
    const data = params.beaconRequest
    ack('current', { ...data, token: 'other-token' })
    ack('other-topic', data)
    ack('current', data, 'tezos:shadownet')
    ack('current', { ...data, id: 'unknown' })
    ack('current', { id: data.id })
    await flush()
    expect(responses).toEqual([])

    client.cancelRequest('owned')
    ack('current', data)
    await flush()
    expect(responses).toEqual([])
  })

  it.each(['sign', 'operation'] as const)(
    'does not send %s ACK parameters after the session stops accepting the convention',
    async (kind) => {
      acceptAcks()
      tokens.hold = true
      const sending = client.sendMessage(
        await serializer.serialize({ version: '2', senderId: 'dapp', ...message('revoked', kind) })
      )
      await flush()
      expect(tokens.entered).toBe(true)
      const current = mockRemote.session.get()
      current.namespaces.tezos.events = []
      mockHandlers.get('session_update')?.({
        topic: 'current',
        params: { namespaces: current.namespaces }
      })
      tokens.pending.resolve('allocated-token')
      await flush()
      await sending
      await flush()

      // The namespace update itself asks the wallet for the account key; nothing else is sent.
      expect(mockRequests.map(({ input }) => input.request.method)).toEqual(['tezos_getAccounts'])
      expect(responses).toContainEqual(
        expect.objectContaining({
          id: 'revoked',
          type: BeaconMessageType.Error,
          errorType: BeaconErrorType.ABORTED_ERROR
        })
      )
    }
  )

  it('offers the convention in a new session proposal', async () => {
    await client.sendMessage(
      await serializer.serialize({
        id: 'permission',
        type: BeaconMessageType.PermissionRequest,
        version: '2',
        senderId: 'dapp',
        network: { type: NetworkType.MAINNET },
        appMetadata: { name: 'dapp', senderId: 'dapp' }
      })
    )
    await flush()
    expect(mockRemote.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionProperties: expect.objectContaining({ beacon_request_ack: '1' })
      })
    )
  })
})
