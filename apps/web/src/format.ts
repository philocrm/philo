import type { LeadEventRecord, LeadRecord } from './api.ts'

/**
 * A `fields` key as submitted, made readable: `years_experience`,
 * `years-experience` and `yearsExperience` all become `Years experience`. The
 * stored key is never rewritten — intake keeps the payload as sent (ADR-0003)
 * and this is presentation only.
 */
export function humanizeKey(key: string): string {
  const words = key
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((word) => word !== '')
  if (words.length === 0) return key
  return words
    // An all-caps word is left alone: this funnel is full of acronyms, and
    // "Cdl class" is worse than the inconsistency of not lowercasing it.
    .map((word, index) => {
      if (word.length > 1 && word === word.toUpperCase()) return word
      const lower = word.toLowerCase()
      return index === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower
    })
    .join(' ')
}

/**
 * A `fields` value as text. The column is raw JSON, so a form can put anything
 * in it — an array from a multi-select, a boolean from a checkbox, an object
 * from a nested payload — and every one of them has to render as something a
 * person can read rather than as `[object Object]`.
 */
export function formatFieldValue(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'string') return value.trim() === '' ? '—' : value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (Array.isArray(value)) {
    return value.length === 0 ? '—' : value.map((entry) => formatFieldValue(entry)).join(', ')
  }
  return JSON.stringify(value)
}

/** Absolute, in the reader's own locale and zone. Timestamps arrive as ISO UTC. */
export function formatDateTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/**
 * The day of an instant, short enough for a table cell: `Dec 6`, with the year
 * only when it is not this year. The full time goes in the cell's title.
 */
export function formatDay(iso: string, now: Date = new Date()): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  })
}

/**
 * How long ago an instant was, compact enough for a table cell: `just now`,
 * `40m`, `30h`, `9d`. Hours run to two days before switching, because "a day"
 * hides the difference between 24 and 47 hours that a 48-hour follow-up
 * promise turns on. A time in the future (a skewed clock) reads as just now.
 */
export function formatElapsed(iso: string, now: number = Date.now()): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return iso
  const minutes = Math.floor((now - then) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

/**
 * A next step's `at` — ADR-0017 — as a person reads it: `Tue, Dec 8` or
 * `Tue, Dec 8, 2:00 PM`. The value is a wall-clock reading in the business's
 * zone, not an instant, so it is shown as written and never shifted into the
 * reader's zone. The year shows only when it is not this year.
 */
export function formatNextStep(at: string, now: Date = new Date()): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(at)
  if (match === null) return at
  const [, year, month, day, hour, minute] = match
  const timed = hour !== undefined
  const date = new Date(Number(year), Number(month) - 1, Number(day), timed ? Number(hour) : 0, timed ? Number(minute) : 0)
  return date.toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
    ...(timed ? { hour: 'numeric', minute: '2-digit' } : {}),
  })
}

const CONTACT_LABELS: Record<string, string> = {
  call: 'Call logged',
  email: 'Email logged',
  text: 'Text logged',
  meeting: 'Meeting logged',
}

/** How a lead is named in a list or a heading when the form gave no name. */
export function leadTitle(lead: Pick<LeadRecord, 'id' | 'name' | 'email' | 'phone'>): string {
  return lead.name ?? lead.email ?? lead.phone ?? `Lead ${lead.id}`
}

/** Both ways to reach a lead on one line, for a row or a card. */
export function leadContact(lead: Pick<LeadRecord, 'email' | 'phone'>): string {
  const parts = [lead.email, lead.phone].filter((part): part is string => part !== null)
  return parts.length === 0 ? '—' : parts.join(' · ')
}

/**
 * Who did it. Intake writes `form:<form_key>` and that key is the unguessable
 * secret the public endpoint is addressed by (DESIGN.md, Intake endpoint), so
 * it is deliberately never rendered — the form is identified by the lead's
 * `source` instead, which is the form's name. A colleague is named from
 * `people` (id → name, from `GET /api/v1/users`) when it is known.
 */
export function actorLabel(actor: string, currentUserId: number, people?: ReadonlyMap<number, string>): string {
  if (actor === `user:${currentUserId}`) return 'You'
  const colleague = /^user:(\d+)$/.exec(actor)?.[1]
  if (colleague !== undefined) return people?.get(Number(colleague)) ?? 'A user'
  if (actor.startsWith('user:')) return 'A user'
  // ADR-0033: the model wrote it, at the request of the person named.
  const asker = /^ai:(\d+)$/.exec(actor)?.[1]
  if (asker !== undefined) {
    if (Number(asker) === currentUserId) return 'AI, for you'
    const name = people?.get(Number(asker))
    return name === undefined ? 'AI' : `AI, for ${name}`
  }
  if (actor.startsWith('form:')) return 'Intake form'
  // ADR-0035/0036: a follow-up step, the lead booking or cancelling from their link.
  if (actor.startsWith('sequence:')) return 'Follow-ups'
  if (actor.startsWith('booking:') || actor === 'lead') return 'The lead'
  // ADR-0014: a stage-timer rule moved the lead, with no person behind it.
  if (actor.startsWith('rule:')) return 'Automatic rule'
  // What the REST and MCP surfaces write for a headless caller — see
  // actorOf in packages/server/src/auth/middleware.ts. Without the `oauth:` branch a connector's
  // writes fall through to 'System' and become indistinguishable from
  // Philo's own, which is the distinction `actor` exists to make.
  if (actor.startsWith('api_key:')) return 'API key'
  if (actor.startsWith('oauth:')) return 'Connected app'
  return 'System'
}

export interface EventSummary {
  /** The one-line heading for this entry. */
  label: string
  /** Optional supporting text — a stage transition, an email subject. */
  detail: string | undefined
  /** Free text the operator wrote, rendered as a block rather than inline. */
  body: string | undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function stageName(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  return text((value as { name?: unknown }).name)
}

/**
 * A timeline entry in words. The four types are the contract in DESIGN.md
 * (Data model); an unrecognised one still renders, because the timeline is a
 * log and a reader is better served by a plain row than by a gap.
 */
export function describeEvent(event: LeadEventRecord): EventSummary {
  const payload = event.payload
  if (event.type === 'created') {
    const form = text(payload['form'])
    return {
      label: 'Lead created',
      detail: form !== undefined ? `from ${form}` : payload['via'] === 'import' ? 'from a CSV import' : undefined,
      body: undefined,
    }
  }
  if (event.type === 'stage_changed') {
    const from = stageName(payload['from'])
    const to = stageName(payload['to'])
    return {
      label: 'Stage changed',
      detail: to === undefined ? undefined : `${from ?? 'Unknown'} → ${to}`,
      body: undefined,
    }
  }
  if (event.type === 'note_added' && typeof payload['contact'] === 'string') {
    const contactedAt = text(payload['contactedAt'])
    // Said only when the contact was logged late; a call logged as it happened
    // already carries its time on the entry.
    const late = contactedAt !== undefined && Math.abs(Date.parse(contactedAt) - Date.parse(event.createdAt)) > 60_000
    return {
      label: CONTACT_LABELS[payload['contact']] ?? 'Contact logged',
      detail: late ? `for ${formatDateTime(contactedAt)}` : undefined,
      body: text(payload['note']) ?? '',
    }
  }
  if (event.type === 'note_added') {
    return {
      label: payload['system'] === true ? 'System note' : 'Note added',
      detail: undefined,
      body: text(payload['note']) ?? '',
    }
  }
  if (event.type === 'email_sent') {
    const subject = text(payload['subject'])
    return {
      label: 'Email sent',
      detail: subject === undefined ? text(payload['template']) : `“${subject}”`,
      body: undefined,
    }
  }
  // ADR-0019: the timeline holds the message's id only; the Email panel has the words.
  if (event.type === 'message_sent') {
    return { label: payload['kind'] === 'stage_email' ? 'Stage email sent' : 'Email sent', detail: undefined, body: undefined }
  }
  if (event.type === 'message_drafted') {
    return { label: payload['kind'] === 'stage_email' ? 'Stage email drafted' : 'Email drafted', detail: 'Waiting for approval', body: undefined }
  }
  if (event.type === 'sequence_started') {
    return { label: 'Follow-ups started', detail: undefined, body: undefined }
  }
  if (event.type === 'sequence_step') {
    const step = typeof payload['step'] === 'number' ? payload['step'] : undefined
    const of = typeof payload['of'] === 'number' ? payload['of'] : undefined
    const place = step === undefined ? 'Follow-up step' : of === undefined ? `Follow-up step ${step}` : `Follow-up step ${step} of ${of}`
    return { label: place, detail: payload['draft'] === true ? 'Drafted for approval' : 'Queued to send', body: undefined }
  }
  if (event.type === 'sequence_stopped') {
    return { label: 'Follow-ups stopped', detail: SEQUENCE_STOPS[text(payload['reason']) ?? ''], body: undefined }
  }
  if (event.type === 'booking_created' || event.type === 'booking_cancelled') {
    const at = text(payload['startsAt'])
    const when = at === undefined ? undefined : new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    const name = text(payload['type'])
    const detail = [name, when].filter((part) => part !== undefined).join(', ') || undefined
    return { label: event.type === 'booking_created' ? 'Meeting booked' : 'Meeting cancelled', detail, body: undefined }
  }
  if (event.type === 'chat_started') {
    const count = typeof payload['messages'] === 'number' ? payload['messages'] : 0
    return {
      label: 'Started a chat on your website',
      detail: count > 0 ? `${count} ${count === 1 ? 'message' : 'messages'} so far` : undefined,
      body: undefined,
    }
  }
  if (event.type === 'site_visited') {
    const path = text(payload['landingPath'])
    const from = text(payload['referrerHost'])
    const detail = path === undefined ? undefined : from === undefined ? `Landed on ${path}` : `Landed on ${path} from ${from}`
    return { label: 'Visited your website', detail, body: undefined }
  }
  if (event.type === 'channel_opt_out') {
    return { label: 'Opted out', detail: `of ${channelName(text(payload['channel']) ?? '')}`, body: undefined }
  }
  if (event.type === 'message_received') {
    return { label: 'Reply received', detail: payload['assigned'] === true ? 'Filed from the review queue' : undefined, body: undefined }
  }
  if (event.type === 'message_failed') {
    return { label: 'Email not sent', detail: 'Philo gave up after the last attempt', body: undefined }
  }
  if (event.type === 'details_changed' || event.type === 'fields_changed') {
    const keys = Array.isArray(payload['keys']) ? payload['keys'].filter((key) => typeof key === 'string') : []
    return {
      label: event.type === 'fields_changed' ? 'Fields updated' : 'Details updated',
      detail: keys.length === 0 ? undefined : keys.map(humanizeKey).join(', '),
      body: undefined,
    }
  }
  if (event.type === 'checklist_updated') {
    const key = text(payload['key'])
    const to = text(payload['to'])
    const words: Record<string, string> = { pass: 'passed', flag: 'flagged', unknown: 'not sure' }
    return {
      label: 'Checklist updated',
      detail:
        key === undefined ? undefined : `${humanizeKey(key)}: ${to === undefined ? 'cleared' : (words[to] ?? to)}`,
      body: undefined,
    }
  }
  if (event.type === 'next_step_changed') {
    // Dates only: the note is not on the timeline (ADR-0017).
    const from = text(payload['from'])
    const to = text(payload['to'])
    const detail =
      to === undefined
        ? from === undefined
          ? undefined
          : `${formatNextStep(from)} cleared`
        : from === undefined
          ? `set for ${formatNextStep(to)}`
          : from === to
            ? `note changed for ${formatNextStep(to)}`
            : `${formatNextStep(from)} → ${formatNextStep(to)}`
    return { label: 'Next step', detail, body: undefined }
  }
  if (event.type === 'attachment_added' || event.type === 'attachment_removed') {
    return {
      label: event.type === 'attachment_added' ? 'File attached' : 'File removed',
      detail: text(payload['filename']),
      body: undefined,
    }
  }
  return { label: humanizeKey(event.type), detail: undefined, body: undefined }
}

/** A file size the way a file manager shows one. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const SENSITIVE_REASONS: Record<string, string> = {
  id_number: 'an ID number',
  birth_date: 'a date of birth',
  document: 'a document or photo',
}

/**
 * What a `sensitive` flag on an inbound email says — ADR-0019, D1: a label
 * only. Nothing is hidden: everyone who works the lead sees the message.
 */
export function sensitiveNotice(flags: readonly string[]): string | undefined {
  if (!flags.includes('sensitive')) return undefined
  const reasons = flags.flatMap((flag) => (SENSITIVE_REASONS[flag] === undefined ? [] : [SENSITIVE_REASONS[flag]]))
  const list =
    reasons.length <= 1 ? (reasons[0] ?? 'personal details') : `${reasons.slice(0, -1).join(', ')} and ${reasons.at(-1)}`
  return `This email looks like it contains ${list}. Handle it with care.`
}

/** A span in seconds as a person reads it: `45m`, `6h`, `3d`. */
export function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60)
  if (minutes < 1) return '<1m'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

/** A channel's name for people — ADR-0034. */
/** Why follow-ups stopped, for the timeline — ADR-0035. */
const SEQUENCE_STOPS: Record<string, string> = {
  stage_changed: 'Moved to another stage',
  replied: 'The lead replied',
  unreachable: 'Not reachable on the step’s channel',
  spam: 'Marked as spam',
  render_failed: 'A step could not be filled in',
  stopped_by_person: 'Stopped by hand',
  sequence_off: 'The sequence was turned off',
}

export function channelName(channel: string): string {
  if (channel === 'email') return 'email'
  if (channel === 'telegram') return 'Telegram'
  if (channel === 'webhook') return 'gateway'
  if (channel === 'sms') return 'SMS'
  if (channel === 'webchat') return 'website chat'
  return channel
}
