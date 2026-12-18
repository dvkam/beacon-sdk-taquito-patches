import { LocalStorage } from '@ecadlabs/beacon-core'
import { MatrixClient } from '../../src/matrix-client/MatrixClient'

describe('Matrix long poll', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  // The relays sit behind Cloudflare, which ends a proxied request after 100 seconds.
  it('asks the relay to hold an idle /sync for 90 seconds', async () => {
    const syncs: URL[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/login')) {
        return Response.json({ user_id: '@user:relay.example', access_token: 'token' })
      }
      if (!url.pathname.endsWith('/sync')) {
        return Response.json({})
      }
      syncs.push(url)
      if (syncs.length === 1) {
        return Response.json({ next_batch: 's1' })
      }

      return new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      )
    })
    const client = MatrixClient.create({
      baseUrl: 'https://relay.example',
      storage: new LocalStorage()
    })

    await client.start({ id: 'user', password: 'password', deviceId: 'device' })
    await vi.waitFor(() => expect(syncs).toHaveLength(2))
    await client.stop()

    expect(syncs[0]?.searchParams.has('timeout')).toBe(false)
    expect(syncs[1]?.searchParams.get('timeout')).toBe('90000')
  })
})
