import type { SessionTypes } from '@walletconnect/types'
import { isConformingNamespaces, isExpired } from '@walletconnect/utils'

/**
 * Why sign-client's `update()` would refuse `namespaces` because they leave out a chain, method
 * or event the session requires, or `undefined` when they conform. Also `undefined` for a missing
 * or expired session: `update()` reports those itself, and it deletes an expired session.
 */
export const getNonConformingUpdateReason = (
  session: SessionTypes.Struct | undefined,
  namespaces: SessionTypes.Namespaces
): string | undefined => {
  if (!session || isExpired(session.expiry)) {
    return undefined
  }

  return isConformingNamespaces(session.requiredNamespaces ?? {}, namespaces, 'update()')?.message
}
