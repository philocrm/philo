import { randomBytes } from 'node:crypto'

/** A blob key: 32 lowercase hex characters — ADR-0027. */
export const BLOB_KEY = /^[0-9a-f]{32}$/

/** A fresh key: 128 random bits, never derived from anything a user sent. */
export function newBlobKey(): string {
  return randomBytes(16).toString('hex')
}

/** `key`, once it is known to be one — so it can never name a path or another object. */
export function checkedBlobKey(key: string): string {
  if (!BLOB_KEY.test(key)) throw new Error('invalid blob key')
  return key
}
