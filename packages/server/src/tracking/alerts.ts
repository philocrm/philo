/*
 * "Back on site" — ADR-0037, 16.2. When a known lead starts a new visit, and
 * no alert went out for that lead in the last day, the devices that get new
 * leads hear about it by push and in the app's live stream.
 */

import type { ChangeEvent } from '../events/feed.ts'
import { findLead } from '../leads/service.ts'
import { buildVisitNotification, createVisitPusher, type PushDeps } from '../push/service.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'

export interface VisitAlertDeps {
  tenant: PhiloTenantContext
  push?: PushDeps | undefined
}

/** Whether a change is a return visit worth telling people about. */
export function isVisitAlert(event: ChangeEvent): boolean {
  return event.type === 'lead.visited' && event.data.visit?.alert === true && event.data.leadId !== undefined
}

/** Returns the unsubscribe. A failure is logged; the visit is already stored. */
export function startVisitAlerts(deps: VisitAlertDeps): () => void {
  const push = deps.push === undefined ? undefined : createVisitPusher(deps.push)
  return deps.tenant.feed.listen(async (event) => {
    if (!isVisitAlert(event)) return
    const leadId = event.data.leadId!
    const landingPath = event.data.visit!.landingPath
    try {
      const lead = await findLead(deps.tenant.db, leadId)
      if (lead === undefined || lead.isSpam) return
      deps.tenant.live.publish(buildVisitNotification(lead, landingPath, deps.tenant.urls.appUrl).notification)
    } catch (error: unknown) {
      console.error(`lead ${leadId}: in-app visit alert failed`, error)
      return
    }
    push?.(leadId, landingPath)
  })
}
