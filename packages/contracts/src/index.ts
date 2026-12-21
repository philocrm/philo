/**
 * The interfaces Philo's core depends on for tenancy and storage — ADR-0027.
 * Types only: this package has no runtime code and no dependency on the
 * server, so a module can be built against it alone.
 *
 * Module Interfaces under the Philo Module Exception (ADR-0026), as listed in
 * docs/MODULE-INTERFACES.md from the first release after v0.11.0 —
 * ADR-0030. Within a major version their fields are only added, never
 * removed or retyped.
 */

export type {
  ChannelCapabilities,
  ChannelDriver,
  ChannelInbound,
  ChannelOutbound,
  ChannelSendResult,
  ChannelSink,
} from './channel.ts'
export type { BlobStore, StoredBlob } from './blob-store.ts'
export type { ModelMessage, ModelProvider, ModelRequest, ModelResult } from './model.ts'
export type { TenancyProvider, TenantContext, TenantRequest, TenantSpec, TenantUrls } from './tenancy.ts'
