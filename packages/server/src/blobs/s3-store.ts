import type { BlobStore, StoredBlob } from '@philo/contracts'
import { createHash } from 'node:crypto'
import { AwsClient } from 'aws4fetch'
import { BLOB_KEY, checkedBlobKey } from './key.ts'

/** Where an S3 store keeps its objects — `PHILO_S3_*`, ADR-0027. */
export interface S3StoreConfig {
  bucket: string
  region: string
  /**
   * The service's origin, such as `https://s3.us-east-1.amazonaws.com` or an
   * S3-compatible provider's. No trailing slash.
   */
  endpoint: string
  /** Address the bucket in the path (`endpoint/bucket/key`) rather than the host name. */
  pathStyle: boolean
  accessKeyId: string
  secretAccessKey: string
  /** Put in front of every key: empty, or text ending in `/`. */
  prefix: string
  /**
   * A 256-bit key, base64, that every object is written and read with
   * (SSE-C) — ADR-0030. The service encrypts with it and keeps only its
   * hash, so the bytes cannot be read back without it. Unset: the bucket's
   * own encryption applies.
   */
  encryptionKey?: string | undefined
}

/**
 * The SSE-C headers for a base64 key — S3's customer-provided encryption.
 * Throws unless the key is exactly 32 bytes, so a wrong one fails at boot,
 * not on the first file.
 */
export function customerKeyHeaders(key: string): Record<string, string> {
  const bytes = Buffer.from(key, 'base64')
  if (bytes.length !== 32 || bytes.toString('base64') !== key.trim()) {
    throw new Error('an S3 encryption key must be 32 bytes, base64-encoded (openssl rand -base64 32)')
  }
  return {
    'x-amz-server-side-encryption-customer-algorithm': 'AES256',
    'x-amz-server-side-encryption-customer-key': bytes.toString('base64'),
    'x-amz-server-side-encryption-customer-key-md5': createHash('md5').update(bytes).digest('base64'),
  }
}

/** The AWS origin for a region, when no endpoint is configured. */
export function awsS3Endpoint(region: string): string {
  return `https://s3.${region}.amazonaws.com`
}

/** Pages of a listing, at most; past it the sweep stops and finishes on its next run. */
const MAX_LIST_PAGES = 10_000

/**
 * Bytes as objects in an S3 bucket — ADR-0027, the store besides the
 * filesystem. Requests are signed with SigV4, so any S3-compatible service
 * works. A put is conditional (`If-None-Match: *`), so it never replaces an
 * object, as the filesystem store never replaces a file; a service that does
 * not support conditional writes is not supported.
 *
 * The bucket is the operator's: encryption at rest, versioning and lifecycle
 * rules are set on it, not here — except a customer-provided key (SSE-C),
 * which a store can carry so one tenant's objects need its own key to read. With versioning on, a deleted object's old
 * versions stay until a lifecycle rule expires them — DESIGN.md (Erasure).
 */
export class S3BlobStore implements BlobStore {
  private readonly client: AwsClient
  private readonly config: S3StoreConfig
  /** Sent with every put and get when the store has a key: SSE-C. */
  private readonly keyHeaders: Record<string, string>

  constructor(config: S3StoreConfig) {
    this.config = config
    this.keyHeaders = config.encryptionKey === undefined ? {} : customerKeyHeaders(config.encryptionKey)
    this.client = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      service: 's3',
      region: config.region,
      // Transient failures (5xx, a dropped connection) are retried a few
      // times; a put stays safe to repeat because it is conditional.
      retries: 3,
    })
  }

  /** The bucket's own URL, with a trailing slash. */
  private bucketUrl(): string {
    return s3BucketUrl(this.config)
  }

  private objectUrl(key: string): string {
    return `${this.bucketUrl()}${encodePath(this.config.prefix)}${checkedBlobKey(key)}`
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    const res = await this.client.fetch(this.objectUrl(key), {
      method: 'PUT',
      body: data,
      headers: { 'content-type': 'application/octet-stream', 'if-none-match': '*', ...this.keyHeaders },
    })
    // 409: a conditional write raced another on the same key.
    if (res.status === 412 || res.status === 409) {
      await res.body?.cancel()
      throw new Error('blob key already stored')
    }
    await expectOk(res, 'PUT')
  }

  async get(key: string): Promise<ReadableStream<Uint8Array> | undefined> {
    const res = await this.client.fetch(this.objectUrl(key), { method: 'GET', headers: this.keyHeaders })
    if (res.status === 404) {
      await res.body?.cancel()
      return undefined
    }
    if (!res.ok) await expectOk(res, 'GET')
    return res.body ?? undefined
  }

  async delete(key: string): Promise<void> {
    const res = await this.client.fetch(this.objectUrl(key), { method: 'DELETE' })
    if (res.status === 404) {
      await res.body?.cancel()
      return
    }
    await expectOk(res, 'DELETE')
  }

  async *list(): AsyncIterable<StoredBlob> {
    const { prefix } = this.config
    let token: string | undefined
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const query = new URLSearchParams({ 'list-type': '2', prefix })
      if (token !== undefined) query.set('continuation-token', token)
      const res = await this.client.fetch(`${this.bucketUrl()}?${query.toString()}`, { method: 'GET' })
      await expectOk(res, 'LIST', false)
      const listing = parseListing(await res.text())
      for (const { key, storedAt } of listing.objects) {
        if (!key.startsWith(prefix)) continue
        const name = key.slice(prefix.length)
        // Anything else under the prefix is not Philo's to report or sweep.
        if (BLOB_KEY.test(name)) yield { key: name, storedAt }
      }
      if (listing.next === undefined) return
      token = listing.next
    }
  }
}

/** A bucket's own URL, with a trailing slash: in the path or the host name. */
export function s3BucketUrl(config: Pick<S3StoreConfig, 'endpoint' | 'bucket' | 'pathStyle'>): string {
  const { endpoint, bucket, pathStyle } = config
  if (pathStyle) return `${endpoint}/${encodeURIComponent(bucket)}/`
  const url = new URL(endpoint)
  url.hostname = `${bucket}.${url.hostname}`
  return url.toString()
}

/** A key prefix as a URL path: each segment encoded, the slashes kept. */
export function encodePath(prefix: string): string {
  return prefix.split('/').map(encodeURIComponent).join('/')
}

/** Throws for a failed answer, naming S3's error code but not its message. */
export async function expectOk(res: Response, operation: string, drain = true): Promise<void> {
  if (res.ok) {
    if (drain) await res.body?.cancel()
    return
  }
  const text = await res.text().catch(() => '')
  const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1]
  throw new Error(`s3 ${operation} answered ${res.status}${code === undefined ? '' : ` ${decodeXml(code)}`}`)
}

/** An object a listing names, with its size in bytes. */
export interface ListedObject extends StoredBlob {
  size: number
}

interface Listing {
  objects: ListedObject[]
  next: string | undefined
}

/**
 * The parts of a ListObjectsV2 answer the sweep needs. The XML is S3's own,
 * flat and entity-escaped, so element text is read directly rather than with
 * a parser.
 */
export function parseListing(xml: string): Listing {
  const objects: ListedObject[] = []
  for (const [, body] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const key = /<Key>([^<]*)<\/Key>/.exec(body ?? '')?.[1]
    const modified = /<LastModified>([^<]*)<\/LastModified>/.exec(body ?? '')?.[1]
    if (key === undefined || modified === undefined) continue
    const storedAt = new Date(modified)
    if (Number.isNaN(storedAt.getTime())) continue
    const size = Number(/<Size>(\d+)<\/Size>/.exec(body ?? '')?.[1] ?? 0)
    objects.push({ key: decodeXml(key), storedAt, size })
  }
  const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml)
  const token = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1]
  return { objects, next: truncated && token !== undefined ? decodeXml(token) : undefined }
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeXml(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, entity: string) => {
    if (entity.startsWith('#x')) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16))
    if (entity.startsWith('#')) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10))
    return XML_ENTITIES[entity] ?? ''
  })
}
