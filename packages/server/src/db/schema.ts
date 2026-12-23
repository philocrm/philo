import { DB_KIND } from './kind.ts'
import * as pg from './pg/schema.ts'
import * as sqlite from './sqlite/schema.ts'

/*
 * The tables services query — ADR-0028. Services type-check against the SQLite
 * schema; on Postgres (PHILO_DB=postgres) the same names hold the Postgres
 * tables, which test/pg-schema.test.ts keeps column for column in step. That
 * cast is made once, here, so no service names a backend.
 */
const tables = (DB_KIND === 'postgres' ? pg : sqlite) as unknown as typeof sqlite

export const pipelines = tables.pipelines
export const stages = tables.stages
export const funnelFields = tables.funnelFields
export const funnelChecklistItems = tables.funnelChecklistItems
export const stageRules = tables.stageRules
export const intakeForms = tables.intakeForms
export const leads = tables.leads
export const leadEvents = tables.leadEvents
export const leadMessages = tables.leadMessages
export const heldAttachments = tables.heldAttachments
export const leadAttachments = tables.leadAttachments
export const blobDeletions = tables.blobDeletions
export const leadAttachmentBlobs = tables.leadAttachmentBlobs
export const emailTemplates = tables.emailTemplates
export const settings = tables.settings
export const users = tables.users
export const accountLinks = tables.accountLinks
export const sessions = tables.sessions
export const apiKeys = tables.apiKeys
export const oauthClients = tables.oauthClients
export const authorizationCodes = tables.authorizationCodes
export const accessTokens = tables.accessTokens
export const refreshTokens = tables.refreshTokens
export const pushSubscriptions = tables.pushSubscriptions
export const webhooks = tables.webhooks
export const conversionConnections = tables.conversionConnections
export const conversionSends = tables.conversionSends
export const conversionSuppressions = tables.conversionSuppressions
export const savedViews = tables.savedViews
export const aiRequests = tables.aiRequests
export const aiBriefs = tables.aiBriefs
export const leadChannelIdentities = tables.leadChannelIdentities
export const stageSequences = tables.stageSequences
export const sequenceSteps = tables.sequenceSteps
export const leadSequenceRuns = tables.leadSequenceRuns
export const bookingTypes = tables.bookingTypes
export const bookings = tables.bookings
export const siteVisitors = tables.siteVisitors
export const siteVisits = tables.siteVisits
export const sitePageViews = tables.sitePageViews
export const webChats = tables.webChats
export const webChatMessages = tables.webChatMessages
export const conversationClaims = tables.conversationClaims
export const savedReplies = tables.savedReplies
export const auditEvents = tables.auditEvents
export const totpFactors = tables.totpFactors
export const recoveryCodes = tables.recoveryCodes
export const passkeys = tables.passkeys
export const portalLinks = tables.portalLinks
export const agentEvents = tables.agentEvents
export const agentEventSubscriptions = tables.agentEventSubscriptions
