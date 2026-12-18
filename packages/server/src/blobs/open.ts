import type { BlobStore } from '@philo/contracts'
import { join } from 'node:path'
import type { Config } from '../config.ts'
import { BLOB_DIRNAME, FsBlobStore } from './fs-store.ts'
import { S3BlobStore } from './s3-store.ts'

/** The blob store the config names — ADR-0027: `dataDir/files`, or an S3 bucket. */
export function openConfiguredBlobStore(config: Pick<Config, 'dataDir' | 'storage'>): BlobStore {
  const { storage } = config
  if (storage.kind === 's3') return new S3BlobStore(storage)
  return new FsBlobStore(join(config.dataDir, BLOB_DIRNAME))
}

/** What the boot log prints for the store — never a credential. */
export function describeBlobStore(config: Pick<Config, 'dataDir' | 'storage'>): string {
  const { storage } = config
  if (storage.kind === 's3') return `s3 bucket ${storage.bucket} at ${storage.endpoint}${storage.prefix === '' ? '' : `, under ${storage.prefix}`}`
  return join(config.dataDir, BLOB_DIRNAME)
}
