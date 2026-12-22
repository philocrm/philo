import { createPublicKey } from 'node:crypto'
import { jwtVerify, SignJWT } from 'jose'
import { ID_TOKEN_ALG, type SigningKey } from './signing-key.ts'

/*
 * The proof that a password was right, carried from the dialog's password
 * step to its second-factor step — ADR-0039. Signed with the instance's own
 * key, short-lived, and bound to the client being signed in to, so it can't
 * be replayed into another connection or used once it is stale.
 */

const TICKET_TYPE = 'philo-second-step+jwt'
const TICKET_SECONDS = 10 * 60

/** `code` asks for a code; `enroll` sets an app up; `codes` shows the recovery codes once. */
export type SecondStep = 'code' | 'enroll' | 'codes'

export interface Ticket {
  userId: number
  step: SecondStep
}

export async function issueTicket(
  key: SigningKey,
  issuer: string,
  ticket: Ticket & { clientId: string },
): Promise<string> {
  return new SignJWT({ step: ticket.step, cid: ticket.clientId })
    .setProtectedHeader({ alg: ID_TOKEN_ALG, kid: key.kid, typ: TICKET_TYPE })
    .setIssuer(issuer)
    .setAudience(`${issuer}/oauth/authorize`)
    .setSubject(String(ticket.userId))
    .setIssuedAt()
    .setExpirationTime(`${TICKET_SECONDS}s`)
    .sign(key.privateKey)
}

/** The ticket, or undefined when it is forged, stale, or for another client. */
export async function readTicket(
  key: SigningKey,
  issuer: string,
  token: string,
  clientId: string,
): Promise<Ticket | undefined> {
  try {
    const { payload } = await jwtVerify(token, createPublicKey(key.privateKey), {
      issuer,
      audience: `${issuer}/oauth/authorize`,
      typ: TICKET_TYPE,
      algorithms: [ID_TOKEN_ALG],
    })
    const userId = Number(payload.sub)
    const step = payload['step']
    if (payload['cid'] !== clientId || !Number.isInteger(userId)) return undefined
    if (step !== 'code' && step !== 'enroll' && step !== 'codes') return undefined
    return { userId, step }
  } catch {
    return undefined
  }
}
