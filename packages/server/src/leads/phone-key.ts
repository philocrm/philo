/**
 * The form of a phone number the repeat-applicant hint matches on — DESIGN.md
 * (Repeat applicants): its digits, and only the last ten, so "+1 (555)
 * 201-4410", "1-555-201-4410" and "555.201.4410" are one number. Fewer than
 * seven digits is not a number worth matching on. A hint never merges, so a
 * rare false match costs a glance, not a record.
 */
export const PHONE_KEY_DIGITS = 10
export const MIN_PHONE_KEY_DIGITS = 7

export function phoneKey(phone: string | null | undefined): string | null {
  if (phone === null || phone === undefined) return null
  const digits = phone.replace(/\D/g, '')
  if (digits.length < MIN_PHONE_KEY_DIGITS) return null
  return digits.slice(-PHONE_KEY_DIGITS)
}
