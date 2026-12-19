export type SerializerSizeLimitOperation = 'serialize' | 'deserialize'

/**
 * Thrown when a message is too large for the Base58Check wire format.
 * `limit` and `size` are bytes of JSON for `serialize` and characters for `deserialize`.
 */
export class SerializerSizeLimitError extends Error {
  public readonly operation: SerializerSizeLimitOperation
  public readonly limit: number
  public readonly size: number

  constructor(operation: SerializerSizeLimitOperation, limit: number, size: number) {
    super(
      operation === 'serialize'
        ? `Serialized payload exceeds maximum size of ${limit} bytes`
        : `Encoded payload exceeds maximum length of ${limit} characters`
    )
    this.name = 'SerializerSizeLimitError'
    this.operation = operation
    this.limit = limit
    this.size = size
  }
}
