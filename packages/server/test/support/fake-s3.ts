import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { buffer } from 'node:stream/consumers'

/**
 * Just enough of S3 for the S3 blob store's tests: path-style objects in one
 * bucket, conditional puts, SSE-C keys checked by their MD5, and
 * ListObjectsV2 pages of `pageSize`. It checks
 * that every request carries a SigV4 header for the expected key id; CI also
 * runs the same tests against a real S3-compatible server, which checks the
 * signature itself (test/s3-store.test.ts).
 */
export interface FakeS3 {
  endpoint: string
  bucket: string
  objects: Map<string, FakeObject>
  requests: { method: string; path: string; headers: IncomingMessage['headers'] }[]
  /** Answers the next requests with this status, then behaves again. */
  failNext(status: number, times?: number): void
  close(): Promise<void>
}

/** A stored object, and the MD5 of the SSE-C key it was written with, if any. */
export interface FakeObject {
  data: Buffer
  modified: Date
  keyMd5?: string | undefined
}

export const FAKE_S3_KEY_ID = 'TESTKEYID'
export const FAKE_S3_SECRET = 'test-secret'

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export async function startFakeS3(options: { bucket?: string; pageSize?: number } = {}): Promise<FakeS3> {
  const bucket = options.bucket ?? 'philo-test'
  const pageSize = options.pageSize ?? 1000
  const objects = new Map<string, FakeObject>()
  const requests: FakeS3['requests'] = []
  let failures: { status: number; times: number } | undefined

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://fake')
      requests.push({ method: req.method ?? '', path: url.pathname, headers: req.headers })
      const body = await buffer(req)
      const auth = req.headers.authorization ?? ''
      if (!auth.startsWith(`AWS4-HMAC-SHA256 Credential=${FAKE_S3_KEY_ID}/`) || req.headers['x-amz-date'] === undefined) {
        res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>')
        return
      }
      if (failures !== undefined && failures.times > 0) {
        failures.times -= 1
        res.writeHead(failures.status).end('<Error><Code>InternalError</Code></Error>')
        return
      }
      const [, first, ...rest] = url.pathname.split('/')
      if (first !== bucket) {
        res.writeHead(404).end('<Error><Code>NoSuchBucket</Code></Error>')
        return
      }
      const key = decodeURIComponent(rest.join('/'))
      if (key === '' && req.method === 'GET') {
        const prefix = url.searchParams.get('prefix') ?? ''
        const start = Number(url.searchParams.get('continuation-token') ?? '0')
        const keys = [...objects.keys()].filter((name) => name.startsWith(prefix)).toSorted()
        const page = keys.slice(start, start + pageSize)
        const truncated = start + pageSize < keys.length
        const contents = page
          .map(
            (name) =>
              `<Contents><Key>${escapeXml(name)}</Key><LastModified>${objects.get(name)!.modified.toISOString()}</LastModified><Size>${objects.get(name)!.data.length}</Size></Contents>`,
          )
          .join('')
        res.writeHead(200, { 'content-type': 'application/xml' }).end(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><IsTruncated>${truncated}</IsTruncated>${contents}${truncated ? `<NextContinuationToken>${start + pageSize}</NextContinuationToken>` : ''}</ListBucketResult>`,
        )
        return
      }
      if (req.method === 'PUT') {
        if (req.headers['if-none-match'] === '*' && objects.has(key)) {
          res.writeHead(412).end('<Error><Code>PreconditionFailed</Code></Error>')
          return
        }
        const keyMd5 = req.headers['x-amz-server-side-encryption-customer-key-md5']
        objects.set(key, { data: body, modified: new Date(), keyMd5: typeof keyMd5 === 'string' ? keyMd5 : undefined })
        res.writeHead(200).end()
        return
      }
      if (req.method === 'GET') {
        const object = objects.get(key)
        if (object === undefined) {
          res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>')
          return
        }
        // As S3 does: an object written with a customer key is read only with
        // the same key, and one written without is not read with one.
        if (req.headers['x-amz-server-side-encryption-customer-key-md5'] !== object.keyMd5) {
          res.writeHead(400).end('<Error><Code>InvalidRequest</Code></Error>')
          return
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(object.data)
        return
      }
      if (req.method === 'DELETE') {
        objects.delete(key)
        res.writeHead(204).end()
        return
      }
      res.writeHead(405).end()
    })().catch((error: unknown) => {
      res.writeHead(500).end(String(error))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    endpoint: `http://127.0.0.1:${port}`,
    bucket,
    objects,
    requests,
    failNext(status, times = 1) {
      failures = { status, times }
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
