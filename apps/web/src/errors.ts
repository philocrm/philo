import {
  ApiError,
  MAX_API_KEY_NAME_LENGTH,
  MAX_ATTACHMENT_BYTES,
  MAX_BULK_BODY_LENGTH,
  MAX_BULK_LEADS,
  MAX_FUNNEL_NAME_LENGTH,
  MAX_NOTIFY_RECIPIENTS,
  MAX_PERSON_NAME_LENGTH,
  MAX_RULE_HOURS,
  MAX_SETTINGS_NAME_LENGTH,
  MAX_STAGE_NAME_LENGTH,
  MAX_TEMPLATE_BODY_LENGTH,
  MAX_TEMPLATE_SUBJECT_LENGTH,
  MAX_VIEW_NAME_LENGTH,
  MAX_VIEW_QUERY_LENGTH,
  MAX_VIEWS,
  MIN_PASSWORD_LENGTH,
  type ConversionProvider,
} from '@philo/sdk'
import { ShownError } from './http.ts'
import { translate, type TranslationKey } from './i18n/index.ts'
import { errorsEn } from './i18n/errors.en.ts'

/*
 * What a failure says to the person looking at the screen. The server answers
 * with codes; each part of the app reads them in its own words, because
 * `not_found` while renaming a stage is not about a lead. The words are in the
 * catalogs (i18n/errors.*.ts), so they are looked up when shown, never kept.
 */

type ErrorArea = keyof typeof errorsEn

/** The numbers the messages name. */
const LIMITS = {
  attachmentMb: MAX_ATTACHMENT_BYTES / 1024 / 1024,
  bulkBody: MAX_BULK_BODY_LENGTH,
  bulkLeads: MAX_BULK_LEADS,
  funnelName: MAX_FUNNEL_NAME_LENGTH,
  keyName: MAX_API_KEY_NAME_LENGTH,
  password: MIN_PASSWORD_LENGTH,
  personName: MAX_PERSON_NAME_LENGTH,
  recipients: MAX_NOTIFY_RECIPIENTS,
  ruleHours: MAX_RULE_HOURS,
  settingsName: MAX_SETTINGS_NAME_LENGTH,
  stageName: MAX_STAGE_NAME_LENGTH,
  templateBody: MAX_TEMPLATE_BODY_LENGTH,
  templateSubject: MAX_TEMPLATE_SUBJECT_LENGTH,
  viewName: MAX_VIEW_NAME_LENGTH,
  viewQuery: MAX_VIEW_QUERY_LENGTH,
  views: MAX_VIEWS,
}

/** What `area` says for a code, or undefined when it has nothing of its own to say. */
export function wordsFor<A extends ErrorArea>(area: A, code: string, values: Record<string, string | number> = LIMITS): string | undefined {
  if (!Object.hasOwn(errorsEn[area], code)) return undefined
  return translate(area, code as TranslationKey<A>, values)
}

/**
 * What a lead screen shows a person, and what every other screen falls back
 * to. An error from anywhere but the API is a connection problem, not a
 * rejection, unless it was written to be read (`ShownError`).
 */
export function apiErrorMessage(error: unknown): string {
  if (error instanceof ShownError) return error.message
  if (!(error instanceof ApiError)) return translate('failures', 'unreachable')
  return wordsFor('errors', error.code) ?? translate('failures', 'unknown', { status: error.status })
}

/** Reads a failure in the words of the first of `areas` that knows its code. */
function messageIn(...areas: ErrorArea[]): (error: unknown) => string {
  return (error) => {
    if (error instanceof ApiError) {
      for (const area of areas) {
        const words = wordsFor(area, error.code)
        if (words !== undefined) return words
      }
    }
    return apiErrorMessage(error)
  }
}

export const bulkErrorMessage = messageIn('bulkErrors')
export const stageErrorMessage = messageIn('stageErrors')
export const apiKeyErrorMessage = messageIn('apiKeyErrors')
export const funnelErrorMessage = messageIn('funnelErrors')
export const webhookErrorMessage = messageIn('webhookErrors')
/** A person, or your own account. */
export const peopleErrorMessage = messageIn('peopleErrors')
export const fieldErrorMessage = messageIn('fieldErrors')
export const checklistErrorMessage = messageIn('checklistErrors')
export const ruleErrorMessage = messageIn('ruleErrors')
export const suppressionErrorMessage = messageIn('suppressionErrors')
export const viewErrorMessage = messageIn('viewErrors')
export const bookingErrorMessage = messageIn('bookingErrors')
export const backupErrorMessage = messageIn('backupErrors')
export const savedReplyErrorMessage = messageIn('savedReplyErrors')
export const chatReplyErrorMessage = messageIn('chatReplyErrors')
export const chatErrorMessage = messageIn('chatErrors')
export const trackingErrorMessage = messageIn('trackingErrors')

const metaMessage = messageIn('metaErrors', 'conversionErrors')
const googleMessage = messageIn('googleErrors', 'conversionErrors')

export function conversionErrorMessage(error: unknown, provider: ConversionProvider = 'meta'): string {
  return provider === 'google' ? googleMessage(error) : metaMessage(error)
}

/**
 * A settings failure in words. `send_failed` appends whatever the SMTP server
 * said, and a template refusal what Handlebars said, because that sentence —
 * not the code — is what an operator needs in order to fix it.
 */
export function settingsErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const words = wordsFor('settingsErrors', error.code)
    if (words !== undefined) return error.detail === undefined ? words : `${words} ${error.detail}`
  }
  return apiErrorMessage(error)
}

/** Why a sequence did not save, naming the step when the server did. */
export function sequenceErrorMessage(error: unknown): string {
  if (error instanceof ApiError && (error.code === 'invalid_step' || error.code === 'invalid_template')) {
    const index = error.extra['step']
    if (typeof index === 'number') return translate('sequenceErrors', error.code, { step: index + 1 })
    return translate('sequenceErrors', error.code === 'invalid_step' ? 'aStepInvalid' : 'aStepTemplate')
  }
  return apiErrorMessage(error)
}
