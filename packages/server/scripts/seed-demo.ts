/**
 * Fills a fresh data directory with made-up sample data, for looking at the
 * app with something in it: screenshots, layout work, trying a feature out.
 * Development only. It is not part of the server build and never runs on its
 * own.
 *
 *   npm run seed:demo                      # into apps/standalone/data
 *   PHILO_DATA_DIR=/tmp/philo npm run seed:demo
 *
 * It refuses a directory whose database already has an account, so it cannot
 * be pointed at a real instance by mistake. Delete the directory (or pick a new
 * one) to start over. Sign in afterwards as the admin it prints.
 *
 * Every name, address and number here is invented; addresses use example.com.
 */
import { and, eq } from 'drizzle-orm'
import { randomBytes } from 'node:crypto'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFirstUser } from '../src/auth/credentials.ts'
import { hashPassword } from '../src/auth/password.ts'
import { BLOB_DIRNAME, FsBlobStore } from '../src/blobs/fs-store.ts'
import { createChecklistItem } from '../src/checklist/service.ts'
import { openDatabase, type Db } from '../src/db/index.ts'
import { leadEvents, leadMessages, leads, users } from '../src/db/schema.ts'
import { createField } from '../src/fields/service.ts'
import { createFunnel, defaultFunnelId, updateFunnel } from '../src/funnels/service.ts'
import { addLeadNote, createLead, moveLeadStage, updateLead } from '../src/leads/service.ts'
import { createRule } from '../src/rules/service.ts'
import { writeTimezone } from '../src/settings/zone.ts'
import { createStage, listStages, updateStage } from '../src/stages/service.ts'
import { SingleTenantProvider, type PhiloTenantContext } from '../src/tenancy/single-tenant.ts'
import { createWebhook } from '../src/webhooks/service.ts'

const ADMIN_EMAIL = 'demo@example.com'
const ADMIN_PASSWORD = 'demo-password-123'
const TIMEZONE = 'America/Chicago'

const HOUR = 3_600_000
const DAY = 24 * HOUR

function must<T>(result: { ok: true; value: T } | { ok: false; error: unknown }, what: string): T {
  if (!result.ok) throw new Error(`${what}: ${String(result.error)}`)
  return result.value
}

/** A local `YYYY-MM-DD` some days from today, for next steps. */
function day(offset: number): string {
  const at = new Date(Date.now() + offset * DAY)
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
}

interface SampleLead {
  name: string
  email?: string
  phone?: string
  source: string
  /** Index into the funnel's stages. */
  stage: number
  /** How long ago it came in, in days. */
  age: number
  intake?: Record<string, string>
  values?: Record<string, unknown>
  details?: Record<string, string>
  checklist?: Record<string, { result: 'pass' | 'flag' | 'unknown'; answer?: string }>
  notes?: { note: string; contact?: 'call' | 'email' | 'text' | 'meeting' }[]
  nextStep?: { at: string; note?: string }
  thread?: { direction: 'out' | 'in'; subject: string; body: string }[]
  spam?: boolean
}

const DRIVER_LEADS: SampleLead[] = [
  {
    name: 'Marcus Delgado', email: 'marcus.delgado@example.com', phone: '(555) 201-4410', source: 'Website form', stage: 0, age: 0.1,
    intake: { experience: '6 years OTR', message: 'Looking for regional work with weekends home.' },
    values: { cdl_class: 'A', years_experience: 6, endorsements: ['hazmat', 'tanker'], home_city: 'Springfield' },
  },
  {
    name: 'Priya Natarajan', email: 'priya.n@example.com', source: 'Website form', stage: 0, age: 0.6,
    intake: { experience: '2 years local', message: 'Can start in two weeks.' },
    values: { cdl_class: 'B', years_experience: 2, available_from: day(14) },
  },
  {
    name: 'Tom Whitaker', phone: '(555) 310-9922', source: 'Job board', stage: 0, age: 2,
    nextStep: { at: day(-1), note: 'Call back after 4pm' },
  },
  {
    name: 'Lena Fischer', email: 'lena.fischer@example.com', phone: '(555) 778-0134', source: 'Referral', stage: 1, age: 4,
    values: { cdl_class: 'A', years_experience: 11, endorsements: ['doubles'], owner_operator: true, home_city: 'Riverton' },
    details: { 'Referred by': 'Current driver, terminal 2', 'Preferred route': 'Midwest regional' },
    checklist: { cdl_valid: { result: 'pass' }, clean_record: { result: 'pass', answer: 'One minor ticket in 2019' } },
    notes: [
      { note: 'Left a voicemail.', contact: 'call' },
      { note: 'Spoke for 15 minutes. Strong fit, wants to run her own truck under our authority.', contact: 'call' },
    ],
    nextStep: { at: `${day(1)}T10:00`, note: 'Send lease terms' },
    thread: [
      { direction: 'out', subject: 'Thanks for applying', body: 'Hi Lena,\n\nThanks for applying. Are you free for a quick call tomorrow morning?\n\nThanks' },
      { direction: 'in', subject: 'Re: Thanks for applying', body: 'Tomorrow at 10 works for me. Talk then.\n\nLena' },
    ],
  },
  {
    name: 'Andre Okafor', email: 'andre.okafor@example.com', phone: '(555) 640-2281', source: 'Website form', stage: 1, age: 6,
    values: { cdl_class: 'A', years_experience: 3, home_city: 'Lakeside' },
    checklist: { cdl_valid: { result: 'pass' }, clean_record: { result: 'flag', answer: 'Two speeding tickets last year' } },
    notes: [{ note: 'Asked about pet policy on the road.', contact: 'text' }],
    nextStep: { at: day(-3), note: 'Follow up on MVR' },
  },
  {
    name: 'Grace Liu', email: 'grace.liu@example.com', source: 'Job board', stage: 2, age: 9,
    values: { cdl_class: 'A', years_experience: 8, endorsements: ['hazmat'], available_from: day(7) },
    checklist: { cdl_valid: { result: 'pass' }, clean_record: { result: 'pass' }, regional_ok: { result: 'pass' } },
    notes: [
      { note: 'Requested license copy and MVR.', contact: 'email' },
      { note: 'Documents received, waiting on references.' },
    ],
    nextStep: { at: day(2), note: 'Check references' },
  },
  {
    name: 'Samuel Brooks', phone: '(555) 455-7810', source: 'Walk-in', stage: 2, age: 12,
    values: { cdl_class: 'B', years_experience: 15 },
    checklist: { cdl_valid: { result: 'pass' }, regional_ok: { result: 'unknown' } },
  },
  {
    name: 'Rosa Jiménez', email: 'rosa.jimenez@example.com', phone: '(555) 902-3367', source: 'Referral', stage: 3, age: 16,
    values: { cdl_class: 'A', years_experience: 5, endorsements: ['tanker'], owner_operator: false, home_city: 'Fairview' },
    checklist: { cdl_valid: { result: 'pass' }, clean_record: { result: 'pass' }, regional_ok: { result: 'pass' } },
    notes: [{ note: 'Road test booked with the safety manager.', contact: 'meeting' }],
    nextStep: { at: `${day(0)}T14:30`, note: 'Road test at the yard' },
  },
  {
    name: 'Kevin Park', email: 'kevin.park@example.com', source: 'Website form', stage: 4, age: 30,
    values: { cdl_class: 'A', years_experience: 9, endorsements: ['hazmat', 'doubles'] },
    checklist: { cdl_valid: { result: 'pass' }, clean_record: { result: 'pass' }, regional_ok: { result: 'pass' } },
    notes: [{ note: 'Accepted the offer. Orientation next Monday.', contact: 'call' }],
  },
  {
    name: 'Dana Ruiz', email: 'dana.ruiz@example.com', source: 'Job board', stage: 5, age: 21,
    values: { cdl_class: 'None' },
    checklist: { cdl_valid: { result: 'flag', answer: 'Permit only' } },
    notes: [{ note: 'No CDL yet; suggested reapplying after school.', contact: 'email' }],
  },
  {
    name: 'Win Big Prizes', email: 'promo@example.com', source: 'Website form', stage: 0, age: 1,
    intake: { message: 'Click here for a free cruise!!!' }, spam: true,
  },
]

const SALES_LEADS: SampleLead[] = [
  {
    name: 'Harper & Vale Logistics', email: 'ops@example.com', phone: '(555) 120-4400', source: 'Conference', stage: 1, age: 5,
    details: { Company: 'Harper & Vale Logistics', Budget: 'Q1 planning' },
    notes: [{ note: 'Intro call, interested in a dispatch audit.', contact: 'meeting' }],
    nextStep: { at: day(3), note: 'Send proposal' },
  },
  { name: 'Northgate Freight', email: 'hello@example.com', source: 'Website form', stage: 0, age: 1 },
]

async function seedLeads(tenant: PhiloTenantContext, actor: string, funnelId: number, samples: SampleLead[]): Promise<void> {
  const { db } = tenant
  const stageIds = must(await listStages(tenant, funnelId), 'listing stages').map((stage) => stage.id)
  let messageSeq = 0
  for (const sample of samples) {
    const lead = must(
      await createLead(tenant, {
        name: sample.name, email: sample.email, phone: sample.phone, source: sample.source,
        funnelId, fields: sample.intake, fieldValues: sample.values,
      }, sample.intake ? 'form:website' : actor),
      `creating ${sample.name}`,
    )
    if (sample.details || sample.checklist) {
      must(await updateLead(tenant, lead.id, { details: sample.details, checklist: sample.checklist }, actor), `updating ${sample.name}`)
    }
    if (sample.stage > 0) {
      // Through the open stages in order, then on to a closing one if that is where it ends.
      const path = [...stageIds.slice(1, Math.min(sample.stage, 3) + 1), ...(sample.stage > 3 ? [stageIds[sample.stage]] : [])]
      for (const stageId of path) must(await moveLeadStage(tenant, lead.id, stageId, actor), `moving ${sample.name}`)
    }
    for (const note of sample.notes ?? []) {
      must(await addLeadNote(tenant, lead.id, { note: note.note, contact: note.contact }, actor), `noting ${sample.name}`)
    }
    if (sample.nextStep) must(await updateLead(tenant, lead.id, { nextStep: sample.nextStep }, actor), `next step for ${sample.name}`)
    for (const mail of sample.thread ?? []) {
      const now = new Date()
      const out = mail.direction === 'out'
      const [row] = db.insert(leadMessages).values({
        leadId: lead.id, direction: mail.direction, status: out ? 'sent' : 'received', kind: out ? 'composed' : 'reply',
        fromAddr: out ? 'hiring@example.com' : sample.email!, toAddr: out ? sample.email! : 'hiring@example.com',
        subject: mail.subject, bodyText: mail.body, messageId: `<seed-${randomBytes(6).toString('hex')}-${messageSeq++}@example.com>`,
        actor: out ? actor : 'system', createdAt: now, sentAt: now,
      }).returning({ id: leadMessages.id }).all()
      db.insert(leadEvents).values({
        leadId: lead.id, type: out ? 'message_sent' : 'message_received',
        payload: JSON.stringify({ messageId: row!.id, direction: mail.direction, kind: out ? 'composed' : 'reply' }),
        actor: out ? actor : 'system', createdAt: now,
      }).run()
      db.update(leads).set(out ? { lastContactAt: now } : { lastReplyAt: now }).where(eq(leads.id, lead.id)).run()
    }
    if (sample.spam) db.update(leads).set({ isSpam: true }).where(eq(leads.id, lead.id)).run()
    backdate(db, lead.id, sample.age)
  }
}

/**
 * Spreads a lead's history over the days since it "came in": everything was
 * just written at once, so it would all read "just now" otherwise. The order
 * of events is kept; the last one lands a little before now.
 */
function backdate(db: Db, leadId: number, ageDays: number): void {
  const now = Date.now()
  const start = now - ageDays * DAY
  const events = db.select({ id: leadEvents.id }).from(leadEvents).where(eq(leadEvents.leadId, leadId)).orderBy(leadEvents.id).all()
  const span = Math.max(now - start - HOUR / 2, 0)
  events.forEach((event, index) => {
    const at = new Date(start + (events.length === 1 ? 0 : (span * index) / (events.length - 1)))
    db.update(leadEvents).set({ createdAt: at }).where(eq(leadEvents.id, event.id)).run()
  })
  const lastAt = new Date(start + (events.length === 1 ? 0 : span))
  const stageEvent = db.select({ id: leadEvents.id, createdAt: leadEvents.createdAt }).from(leadEvents)
    .where(and(eq(leadEvents.leadId, leadId), eq(leadEvents.type, 'stage_changed'))).orderBy(leadEvents.id).all().at(-1)
  const lead = db.select().from(leads).where(eq(leads.id, leadId)).get()!
  db.update(leads).set({
    createdAt: new Date(start),
    stageEnteredAt: stageEvent?.createdAt ?? new Date(start),
    lastContactAt: lead.lastContactAt === null ? null : lastAt,
    lastReplyAt: lead.lastReplyAt === null ? null : lastAt,
  }).where(eq(leads.id, leadId)).run()
}

async function main(): Promise<void> {
  const here = fileURLToPath(new URL('.', import.meta.url))
  const dataDir = resolve(process.env['PHILO_DATA_DIR'] || resolve(here, '../../../apps/standalone/data'))
  const db = openDatabase(dataDir)
  const tenant = (await SingleTenantProvider.open(db, new FsBlobStore(join(dataDir, BLOB_DIRNAME)), {
    dataDir,
    // The seed sends nothing; the addresses only fill the tenant context.
    urls: { publicBaseUrl: 'http://localhost:3000', appUrl: 'http://localhost:3000', mcpUrl: 'http://localhost:3000/mcp' },
  })).resolve()
  try {
    if (db.select({ id: users.id }).from(users).limit(1).all().length > 0) {
      console.error(`${dataDir} already has an account. Seed a fresh data directory: delete it, or set PHILO_DATA_DIR.`)
      process.exitCode = 1
      return
    }
    const admin = await createFirstUser(tenant, { email: ADMIN_EMAIL, passwordHash: await hashPassword(ADMIN_PASSWORD), name: 'Demo Admin' })
    if (admin === undefined) throw new Error('could not create the admin')
    const actor = `user:${admin.id}`
    db.insert(users).values({ email: 'sam.dispatch@example.com', passwordHash: '!', name: 'Sam Dispatcher', role: 'user', roleConfirmedAt: new Date() }).run()
    writeTimezone(db, TIMEZONE)

    // The first funnel: a driver-hiring pipeline with fields, a checklist and rules.
    const drivers = (await defaultFunnelId(db))!
    must(await updateFunnel(tenant, drivers, { name: 'Driver applicants' }), 'renaming the funnel')
    const [newStage, contacted, qualified, closed] = must(await listStages(tenant, drivers), 'listing stages')
    must(await updateStage(tenant, contacted!.id, { name: 'Phone screen' }), 'renaming a stage')
    must(await updateStage(tenant, qualified!.id, { name: 'Documents' }), 'renaming a stage')
    must(await updateStage(tenant, closed!.id, { name: 'Road test', isTerminal: false }), 'renaming a stage')
    must(await createStage(tenant, { name: 'Hired', isTerminal: true }, drivers), 'adding a stage')
    must(await createStage(tenant, { name: 'Not a fit', isTerminal: true }, drivers), 'adding a stage')

    must(await createField(tenant, drivers, { key: 'cdl_class', label: 'CDL class', type: 'select', options: ['A', 'B', 'None'], intakeKeys: ['cdl'] }), 'field')
    must(await createField(tenant, drivers, { key: 'years_experience', label: 'Years of experience', type: 'number' }), 'field')
    must(await createField(tenant, drivers, {
      key: 'endorsements', label: 'Endorsements', type: 'multi_select',
      options: [{ value: 'hazmat', label: 'Hazmat' }, { value: 'tanker', label: 'Tanker' }, { value: 'doubles', label: 'Doubles/triples' }],
    }), 'field')
    must(await createField(tenant, drivers, { key: 'available_from', label: 'Available from', type: 'date' }), 'field')
    must(await createField(tenant, drivers, { key: 'owner_operator', label: 'Owner-operator', type: 'boolean' }), 'field')
    must(await createField(tenant, drivers, { key: 'home_city', label: 'Home terminal city', type: 'text' }), 'field')

    must(await createChecklistItem(tenant, drivers, { key: 'cdl_valid', question: 'Holds a current CDL?' }), 'checklist')
    must(await createChecklistItem(tenant, drivers, { key: 'clean_record', question: 'Clean driving record for the last three years?' }), 'checklist')
    must(await createChecklistItem(tenant, drivers, { key: 'regional_ok', question: 'Comfortable with regional routes, home weekends?' }), 'checklist')

    must(await createRule(tenant, drivers, { fromStageId: newStage!.id, toStageId: contacted!.id, condition: 'no_contact', hours: 48 }, actor), 'rule')
    must(await createRule(tenant, drivers, {
      fromStageId: contacted!.id, toStageId: qualified!.id,
      answers: [{ field: 'cdl_class', op: 'in', value: ['A'] }, { check: 'cdl_valid', result: 'pass' }],
    }, actor), 'rule')

    await seedLeads(tenant, actor, drivers, DRIVER_LEADS)

    // A second funnel with a little in it, and a third left empty for empty states.
    const sales = must(await createFunnel(tenant, { name: 'Consulting sales' }), 'adding a funnel').id
    await seedLeads(tenant, actor, sales, SALES_LEADS)
    must(await createFunnel(tenant, { name: 'Dispatcher hiring' }), 'adding a funnel')

    must(await createWebhook(tenant, { url: 'https://hooks.example.com/philo', events: [] }, actor), 'webhook')

    console.log(`Seeded ${dataDir}`)
    console.log(`Sign in as ${ADMIN_EMAIL} with password ${ADMIN_PASSWORD}`)
  } finally {
    db.$client.close()
  }
}

await main()
