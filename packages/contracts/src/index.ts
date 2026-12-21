/**
 * The interfaces Philo's core depends on for tenancy and storage — ADR-0027.
 * Types only: this package has no runtime code and no dependency on the
 * server, so a module can be built against it alone.
 *
 * Not yet Module Interfaces under the Philo Module Exception (ADR-0026,
 * docs/MODULE-INTERFACES.md). Each is listed by a later ADR once it has
 * shipped in a release and settled; until then any of them may change.
 */

export type { BlobStore, StoredBlob } from './blob-store.ts'
export type { TenancyProvider, TenantContext, TenantRequest, TenantSpec, TenantUrls } from './tenancy.ts'
