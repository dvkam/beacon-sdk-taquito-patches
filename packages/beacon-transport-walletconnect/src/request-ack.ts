import type { ProposalTypes } from '@walletconnect/types'

/**
 * Correlated request ACKs, version 1. A convention between this SDK's dApp and wallet adapters,
 * not a WalletConnect or wallet vendor standard.
 *
 * 1. The dApp offers `sessionProperties.beacon_request_ack = "1"` and proposes the
 *    `requestAcknowledged` event.
 * 2. A wallet that supports the convention approves the session with
 *    `sessionProperties.beacon_request_ack_accepted = "1"`. The dApp enables correlation only when
 *    the approved session has that property and grants the event.
 * 3. The dApp then adds `params.beaconRequest = { version: 1, id, token }` to each tezos_sign and
 *    tezos_send request, with a fresh token per request. Legacy sessions keep their parameters.
 * 4. The wallet echoes that object as the `requestAcknowledged` event data. The dApp accepts it
 *    once, for a sent request on the same topic and chain with the same token.
 *
 * An accepted ACK has the same effect as a P2P acknowledge: it removes the dApp request deadline.
 * It does not show whether the wallet will submit the operation.
 */
export const BEACON_REQUEST_ACK_PROPERTY = 'beacon_request_ack'
export const BEACON_REQUEST_ACK_ACCEPTED_PROPERTY = 'beacon_request_ack_accepted'
export const BEACON_REQUEST_ACK_VERSION = '1'
const REQUEST_ACKNOWLEDGED_EVENT = 'requestAcknowledged'

export interface CorrelatedRequestAcknowledgement {
  version: 1
  id: string
  token: string
}

/** Whether a dApp proposal offers correlated ACKs. Used by the wallet. */
export const offersCorrelatedAcknowledgements = (
  properties: ProposalTypes.SessionProperties | undefined,
  events: readonly string[]
): boolean =>
  properties?.[BEACON_REQUEST_ACK_PROPERTY] === BEACON_REQUEST_ACK_VERSION &&
  events.includes(REQUEST_ACKNOWLEDGED_EVENT)

/** Whether an approved session accepted correlated ACKs. */
export const supportsCorrelatedAcknowledgements = (
  properties: ProposalTypes.SessionProperties | undefined,
  events: readonly string[]
): boolean =>
  properties?.[BEACON_REQUEST_ACK_ACCEPTED_PROPERTY] === BEACON_REQUEST_ACK_VERSION &&
  events.includes(REQUEST_ACKNOWLEDGED_EVENT)

export const parseCorrelatedAcknowledgement = (
  value: unknown
): CorrelatedRequestAcknowledgement | undefined => {
  if (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'version' in value &&
    value.version === 1 &&
    'id' in value &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    'token' in value &&
    typeof value.token === 'string' &&
    value.token.length > 0
  ) {
    return { version: 1, id: value.id, token: value.token }
  }

  return undefined
}
