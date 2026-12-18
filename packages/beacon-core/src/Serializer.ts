import { sha256 } from '@noble/hashes/sha256'
import bs58check from 'bs58check'
import { decodeBase58, encodeBase58 } from './utils/base58'

// Keep the existing lightweight path for small pairing and control messages.
const largePayloadBytes = 1024
const checksumBytes = 4
const largeWireDigits = Math.ceil(((largePayloadBytes + checksumBytes) * 8) / Math.log2(58))
// Cap serialized/decoded wire strings at 1 MiB (~750 KiB JSON) to bound O(n^2) Base58 cost on untrusted input.
const maxEncodedLength = 1024 * 1024
const maxSerializedBytes = Math.floor((maxEncodedLength * Math.log2(58)) / 8) - checksumBytes

function checksum(payload: Uint8Array): Buffer {
  const view =
    payload.constructor === Uint8Array
      ? payload
      : new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)

  return Buffer.from(sha256(sha256(view)).subarray(0, checksumBytes))
}

/**
 * @internalapi
 *
 * The Serializer is used to serialize / deserialize JSON objects and encode them with bs58check
 */
export class Serializer {
  /**
   * Serialize and bs58check encode an object
   *
   * @param message JSON object to serialize
   */
  public async serialize(message: unknown): Promise<string> {
    const str = JSON.stringify(message)

    const bytes = Buffer.from(str)
    if (bytes.length > maxSerializedBytes) {
      throw new Error(`Serialized payload exceeds maximum size of ${maxSerializedBytes} bytes`)
    }
    if (bytes.length < largePayloadBytes) {
      return bs58check.encode(bytes)
    }

    return encodeBase58(Buffer.concat([bytes, checksum(bytes)]))
  }

  /**
   * Deserialize a bs58check encoded string
   *
   * @param encoded String to be deserialized
   */
  public async deserialize(encoded: string): Promise<unknown> {
    if (typeof encoded !== 'string') {
      throw new Error('Encoded payload needs to be a string')
    }
    if (encoded.length > maxEncodedLength) {
      throw new Error(`Encoded payload exceeds maximum length of ${maxEncodedLength} characters`)
    }

    if (encoded.length >= largeWireDigits) {
      const raw = decodeBase58(encoded)
      const payloadLength = raw.length - checksumBytes
      const expected = checksum(raw.subarray(0, payloadLength))
      if (raw.readUInt32BE(payloadLength) !== expected.readUInt32BE(0)) {
        throw new Error('Invalid checksum')
      }

      return JSON.parse(raw.toString('utf8', 0, payloadLength))
    }
    const decodedBytes = bs58check.decode(encoded)
    const jsonString = Buffer.from(decodedBytes).toString('utf8')

    return JSON.parse(jsonString)
  }
}
