import { LocalStorage } from '@ecadlabs/beacon-core'
import { Regions } from '@ecadlabs/beacon-types'
import { ExposedPromise, getKeypairFromSeed } from '@ecadlabs/beacon-utils'
import { P2PCommunicationClient } from '../../src/communication-client/P2PCommunicationClient'

const servers = Array.from({ length: 8 }, (_, index) => `relay-${index + 1}.example`)

describe('Relay discovery probes', () => {
  const clients: P2PCommunicationClient[] = []

  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
  })

  afterEach(async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.stop()))
    vi.restoreAllMocks()
    vi.clearAllTimers()
    vi.useRealTimers()
    localStorage.clear()
  })

  /** Each probe waits for the test to answer it. */
  const create = async (nodes: Partial<Record<Regions, string[]>> = {}) => {
    const client = new P2PCommunicationClient(
      'Test',
      await getKeypairFromSeed('discovery-probes'),
      1,
      new LocalStorage('discovery-probes'),
      { [Regions.EUROPE_WEST]: servers, ...nodes }
    )
    clients.push(client)
    const probes = new Map<string, ExposedPromise<{ timestamp: number }>>()
    vi.spyOn(client, 'getBeaconInfo').mockImplementation(async (server) => {
      const answer = new ExposedPromise<{ timestamp: number }>()
      probes.set(server, answer)
      const { timestamp } = await answer.promise

      return { region: Regions.EUROPE_WEST, known_servers: servers, timestamp }
    })

    const probed = (index: number): string => {
      const server = [...probes.keys()][index]
      if (server === undefined) {
        throw new Error(`no probe ${index}`)
      }

      return server
    }

    return { client, probes, probed }
  }

  it('probes two relays and selects the first that answers without probing the rest', async () => {
    const { client, probes, probed } = await create()

    const discovery = client.findBestRegionAndGetServer()
    await vi.advanceTimersByTimeAsync(0)
    expect(probes.size).toBe(2)

    const first = probed(0)
    probes.get(first)?.resolve({ timestamp: 1000 })
    await expect(discovery).resolves.toMatchObject({ server: first })

    await vi.advanceTimersByTimeAsync(60_000)
    expect(probes.size).toBe(2)
  })

  it('probes the remaining relays when the first two are slow', async () => {
    const { client, probes, probed } = await create()

    const discovery = client.findBestRegionAndGetServer()
    await vi.advanceTimersByTimeAsync(999)
    expect(probes.size).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(probes.size).toBe(8)

    const late = probed(5)
    probes.get(late)?.resolve({ timestamp: 2000 })
    await expect(discovery).resolves.toMatchObject({ server: late })
  })

  it('probes every relay at once when relays in more than one region are configured', async () => {
    const american = ['relay-us-1.example', 'relay-us-2.example']
    const { client, probes } = await create({ [Regions.NORTH_AMERICA_EAST]: american })

    const discovery = client.findBestRegionAndGetServer()
    await vi.advanceTimersByTimeAsync(0)
    expect(probes.size).toBe(10)

    // The relay that answers first, here the one nearer to the client, selects the region.
    probes.get('relay-us-2.example')?.resolve({ timestamp: 1000 })
    await expect(discovery).resolves.toMatchObject({ server: 'relay-us-2.example' })
  })

  it('probes the remaining relays at once when the first two fail', async () => {
    const { client, probes } = await create()

    const discovery = client.findBestRegionAndGetServer()
    await vi.advanceTimersByTimeAsync(0)
    for (const answer of probes.values()) {
      answer.reject(new Error('ECONNREFUSED'))
    }
    await vi.advanceTimersByTimeAsync(0)
    expect(probes.size).toBe(8)

    for (const answer of [...probes.values()].slice(2)) {
      answer.reject(new Error('ECONNREFUSED'))
    }
    await expect(discovery).rejects.toThrow('No server responded.')
  })
})
