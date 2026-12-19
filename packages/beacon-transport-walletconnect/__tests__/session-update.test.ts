import type { SessionTypes } from '@walletconnect/types'
import { getNonConformingUpdateReason } from '../src/session-update'

describe('getNonConformingUpdateReason', () => {
  const methods = ['tezos_getAccounts', 'tezos_send', 'tezos_sign']
  const address = 'tz1VSUr8wwNhLAzempoch5d6hLRiTh8Cjcjb'
  const now = Math.floor(Date.now() / 1000)
  const session = (expiry: number) =>
    ({
      topic: 'topic',
      expiry,
      requiredNamespaces: { tezos: { chains: ['tezos:mainnet'], methods, events: [] } },
      namespaces: {}
    }) as unknown as SessionTypes.Struct
  const namespaces = (network: string, granted = methods): SessionTypes.Namespaces => ({
    tezos: { accounts: [`tezos:${network}:${address}`], methods: granted, events: [] }
  })

  it('accepts namespaces that keep the required chain and methods', () => {
    expect(getNonConformingUpdateReason(session(now + 60), namespaces('mainnet'))).toBeUndefined()
  })

  it.each([
    ['another chain', namespaces('ghostnet'), /chains don't satisfy/],
    ['fewer methods', namespaces('mainnet', methods.slice(0, 2)), /methods don't satisfy/]
  ])('returns the WalletConnect reason for %s', (_case, update, reason) => {
    expect(getNonConformingUpdateReason(session(now + 60), update)).toMatch(reason)
  })

  it('leaves a missing or expired session to update()', () => {
    expect(getNonConformingUpdateReason(undefined, namespaces('ghostnet'))).toBeUndefined()
    expect(getNonConformingUpdateReason(session(now - 1), namespaces('ghostnet'))).toBeUndefined()
  })
})
