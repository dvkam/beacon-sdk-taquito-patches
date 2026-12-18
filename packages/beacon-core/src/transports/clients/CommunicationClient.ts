import { PeerInfoType } from '@ecadlabs/beacon-types'
import {
  convertPublicKeyToX25519,
  convertSecretKeyToX25519,
  getHexHash,
  KeyPair,
  sealCryptobox,
  toHex
} from '@ecadlabs/beacon-utils'
import { clientSessionKeys, serverSessionKeys, SessionKeys } from '@stablelib/x25519-session'
import { ClientEventHandlerMap } from './ClientEvents'

// Deriving session keys costs two Ed25519-to-X25519 conversions and an X25519 multiplication,
// several milliseconds in JavaScript. They depend only on the two keys, so each key pair keeps
// the keys it derived: up to 64 entries per key pair, oldest inserted dropped first.
const SESSION_KEY_CACHE_LIMIT = 64
const sessionKeyCache = new WeakMap<KeyPair, Map<string, SessionKeys>>()

const cachedSessionKeys = (
  selfKeypair: KeyPair,
  cacheKey: string,
  derive: () => SessionKeys
): SessionKeys => {
  let cache = sessionKeyCache.get(selfKeypair)
  if (!cache) {
    cache = new Map()
    sessionKeyCache.set(selfKeypair, cache)
  }
  const cached = cache.get(cacheKey)
  if (cached) {
    return cached
  }
  const derived = derive()
  if (cache.size >= SESSION_KEY_CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }
  cache.set(cacheKey, derived)

  return derived
}

/**
 * @internalapi
 *
 *
 */
export abstract class CommunicationClient {
  constructor(protected keyPair?: KeyPair) {}

  public eventHandlers = new ClientEventHandlerMap()

  // todo move OS
  protected isMobileOS = (): boolean =>
    /(Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile|Tablet|Windows Phone|SymbianOS|Kindle)/i.test(
      navigator.userAgent
    )

  /**
   * Get the public key
   */
  public async getPublicKey(): Promise<string> {
    return toHex(this.getKeyPair().publicKey)
  }

  /**
   * get the public key hash
   */
  public async getPublicKeyHash(): Promise<string> {
    return getHexHash(this.getKeyPair().publicKey)
  }

  protected getKeyPair(): KeyPair {
    const keyPair = this.keyPair
    if (!keyPair) {
      throw new TypeError('Missing key pair')
    }

    return keyPair
  }

  /**
   * Create a cryptobox server
   *
   * @param otherPublicKey
   * @param selfKeypair
   */
  protected async createCryptoBoxServer(
    otherPublicKey: string,
    selfKeypair: KeyPair
  ): Promise<SessionKeys> {
    return cachedSessionKeys(selfKeypair, `server:${otherPublicKey}`, () =>
      serverSessionKeys(
        {
          publicKey: convertPublicKeyToX25519(selfKeypair.publicKey),
          secretKey: convertSecretKeyToX25519(selfKeypair.secretKey)
        },
        convertPublicKeyToX25519(Buffer.from(otherPublicKey, 'hex'))
      )
    )
  }

  /**
   * Create a cryptobox client
   *
   * @param otherPublicKey
   * @param selfKeypair
   */
  protected async createCryptoBoxClient(
    otherPublicKey: string,
    selfKeypair: KeyPair
  ): Promise<SessionKeys> {
    return cachedSessionKeys(selfKeypair, `client:${otherPublicKey}`, () =>
      clientSessionKeys(
        {
          publicKey: convertPublicKeyToX25519(selfKeypair.publicKey),
          secretKey: convertSecretKeyToX25519(selfKeypair.secretKey)
        },
        convertPublicKeyToX25519(Buffer.from(otherPublicKey, 'hex'))
      )
    )
  }

  /**
   * Encrypt a message for a specific publicKey (receiver, asymmetric)
   *
   * @param recipientPublicKey
   * @param message
   */
  protected async encryptMessageAsymmetric(
    recipientPublicKey: string,
    message: string
  ): Promise<string> {
    return sealCryptobox(message, Buffer.from(recipientPublicKey, 'hex'))
  }

  public abstract unsubscribeFromEncryptedMessages(): Promise<void>
  public abstract unsubscribeFromEncryptedMessage(senderPublicKey: string): Promise<void>
  // abstract send(message: string, recipient?: string): Promise<void>
  public abstract sendMessage(message: string, peer?: PeerInfoType): Promise<void>
}
