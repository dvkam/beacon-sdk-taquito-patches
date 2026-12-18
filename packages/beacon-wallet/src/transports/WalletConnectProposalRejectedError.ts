/**
 * Thrown by `WalletClient.respondPermission` when the granted scopes do not cover a method the
 * WalletConnect proposal requires. The relay has accepted the rejection, so the request is gone
 * and cannot be answered again.
 */
export class WalletConnectProposalRejectedError extends Error {
  public override readonly name = 'WalletConnectProposalRejectedError'
}
