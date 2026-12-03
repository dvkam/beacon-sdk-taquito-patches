import { expect, it, vi } from 'vitest'

// The codec is an optional peer of the `./wallet` entrypoint only. Loading it from
// the root entrypoint would make every Beacon package require it.
vi.mock('@taquito/michel-codec', () => {
  throw new Error('The root entrypoint must not load @taquito/michel-codec')
})

it('loads the root entrypoint and its sign payload check without the codec', async () => {
  const root = await import('../src/index')

  expect(root.assertSignPayloadConsistent('micheline', '0x0501')).toBe('0501')
  expect(Object.hasOwn(root, 'inspectSignPayload')).toBe(false)
  expect(Object.hasOwn(root, 'packMessageText')).toBe(false)
})
