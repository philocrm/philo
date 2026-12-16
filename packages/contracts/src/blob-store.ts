/**
 * File bytes by key — ADR-0027. The metadata (name, type, size, digest, owner)
 * stays in the database; a store holds only bytes. Keys are chosen by the
 * caller, never derived from user input, and are 32 lowercase hex characters.
 */
export interface BlobStore {
  /**
   * Stores the bytes under a new key. Resolves once they are durable, so a row
   * that names the key may commit after it. Rejects if the key is taken.
   */
  put(key: string, data: Uint8Array): Promise<void>
  /** The bytes, streamed, or undefined when no blob has that key. */
  get(key: string): Promise<ReadableStream<Uint8Array> | undefined>
  /** Removes the bytes. Resolves when they are gone, also when there were none. */
  delete(key: string): Promise<void>
  /**
   * Every stored key with when it was written, for the sweep that removes
   * bytes no row points to. Order is unspecified.
   */
  list(): AsyncIterable<StoredBlob>
}

export interface StoredBlob {
  key: string
  storedAt: Date
}
