import {
  convertPublicKeyToX25519,
  convertSecretKeyToX25519,
  getKeypairFromSeed,
  KeyPair
} from '@ecadlabs/beacon-utils'
import { clientSessionKeys, serverSessionKeys } from '@stablelib/x25519-session'
import { CommunicationClient } from '../../src'

class SessionKeyClient extends CommunicationClient {
  public async sendMessage(_message: string): Promise<void> {}
  public async unsubscribeFromEncryptedMessage(_senderPublicKey: string): Promise<void> {}
  public async unsubscribeFromEncryptedMessages(): Promise<void> {}

  public client(peer: string) {
    return this.createCryptoBoxClient(peer, this.getKeyPair())
  }

  public server(peer: string) {
    return this.createCryptoBoxServer(peer, this.getKeyPair())
  }

  public replaceKeyPair(keyPair: KeyPair): void {
    this.keyPair = keyPair
  }
}

const hex = (keyPair: KeyPair) => Buffer.from(keyPair.publicKey).toString('hex')
const x25519 = (keyPair: KeyPair) => ({
  publicKey: convertPublicKeyToX25519(keyPair.publicKey),
  secretKey: convertSecretKeyToX25519(keyPair.secretKey)
})

describe('CommunicationClient session keys', () => {
  it('derives the keys for a peer once and reuses them', async () => {
    const self = await getKeypairFromSeed('session-keys-self')
    const peer = await getKeypairFromSeed('session-keys-peer')
    const other = await getKeypairFromSeed('session-keys-other')
    const client = new SessionKeyClient(self)

    const sending = await client.client(hex(peer))
    const receiving = await client.server(hex(peer))

    expect(sending).toEqual(
      clientSessionKeys(x25519(self), convertPublicKeyToX25519(peer.publicKey))
    )
    expect(receiving).toEqual(
      serverSessionKeys(x25519(self), convertPublicKeyToX25519(peer.publicKey))
    )
    await expect(client.client(hex(peer))).resolves.toBe(sending)
    await expect(client.server(hex(peer))).resolves.toBe(receiving)
    await expect(client.client(hex(other))).resolves.toEqual(
      clientSessionKeys(x25519(self), convertPublicKeyToX25519(other.publicKey))
    )
  })

  it('derives new keys after the client key pair changes', async () => {
    const first = await getKeypairFromSeed('session-keys-first')
    const second = await getKeypairFromSeed('session-keys-second')
    const peer = await getKeypairFromSeed('session-keys-peer')
    const client = new SessionKeyClient(first)
    await client.client(hex(peer))

    client.replaceKeyPair(second)

    await expect(client.client(hex(peer))).resolves.toEqual(
      clientSessionKeys(x25519(second), convertPublicKeyToX25519(peer.publicKey))
    )
  })
})
