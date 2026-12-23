import { UNFILED_PATH, UnfiledEmail } from './UnfiledEmail.tsx'
import { translate, useT } from './i18n/index.ts'
import { useEffect, useRef, useState } from 'react'
import { fetchLeads } from './api.ts'
import { Account } from './Account.tsx'
import { AccountMenu } from './AccountMenu.tsx'
import { Reports, REPORTS_PATH } from './Reports.tsx'
import { Desk, DESK_PATH } from './Desk.tsx'
import type { WebConfig } from '@philo/sdk'
import type { User } from './auth.ts'
import { FunnelBoard } from './FunnelBoard.tsx'
import { FUNNEL_SECTIONS, FunnelSettings, type FunnelSection } from './FunnelSettings.tsx'
import { FunnelSwitcher } from './FunnelSwitcher.tsx'
import { ACCOUNT_PATH, NO_HOST, useHost } from './host.ts'
import { PlusIcon } from './icons.tsx'
import { dismissInstallPrompt, isInstallPromptDismissed, shouldOfferInstall } from './install.ts'
import { InstallHelper } from './InstallHelper.tsx'
import { LeadDetail } from './LeadDetail.tsx'
import { LeadList } from './LeadList.tsx'
import { NewLead } from './NewLead.tsx'
import { isInAppNotificationsOn, onInAppNotificationsChange, runInAppNotifications } from './push.ts'
import { Link, usePath } from './router.tsx'
import { AdminOnly, SETTINGS_SECTIONS, Settings, type SettingsSection } from './Settings.tsx'
import { thisPage, useUpdateReady } from './update.ts'

export interface AppShellProps {
  user: User
  /** The operator's host script, if any — ADR-0013. */
  web?: WebConfig | undefined
  /** The IdP the PWA signed in with, for the host's context. */
  signIn?: { issuer: string; clientId: string } | undefined
  onSignOut: () => void
  /** A 401 from any screen: the session ended, so hand back to the sign-in screen. */
  onSessionExpired: () => void
  /** Your account screen saved a new name or email. */
  onUserChanged?: ((user: User) => void) | undefined
}

const LEAD_PATH = /^\/leads\/(\d+)$/
const SETTINGS_PATH = /^\/settings(?:\/([\w-]+))?$/
const FUNNEL_PATH = /^\/funnel(?:\/([\w-]+))?$/

/** Due and overdue next steps — ADR-0017. The digest and its push open it. */
export const FOLLOW_UPS_PATH = '/follow-ups'

/** How often the overdue count is re-read, since time alone makes a step overdue. */
const OVERDUE_POLL_MS = 60_000

/**
 * How many leads are overdue, for the badge — ADR-0017. Re-read on every
 * navigation, every minute and when the tab comes back, rather than over a
 * live stream of its own: a count a minute stale is fine, and a second
 * stream per tab is not free. A failure shows no badge; the list itself says
 * what went wrong.
 */
function useOverdueCount(path: string): number | undefined {
  const [count, setCount] = useState<number | undefined>(undefined)
  useEffect(() => {
    let controller = new AbortController()
    const load = () => {
      controller.abort()
      controller = new AbortController()
      fetchLeads({ isSpam: false, nextStep: 'overdue', limit: 1, offset: 0 }, controller.signal).then(
        (page) => setCount(page.total),
        () => undefined,
      )
    }
    load()
    const timer = window.setInterval(load, OVERDUE_POLL_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible') load()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [path])
  return count
}

/** Signs out from a bookmark or the address bar — ADR-0013. */
export const SIGN_OUT_PATH = '/sign-out'

const NO_SIGN_IN = { issuer: '', clientId: '' }

/** A path's section, or undefined for one the area does not have. */
function sectionOf<T extends string>(match: RegExpExecArray | null, sections: Record<T, unknown>, fallback: T): T | undefined {
  if (match === null) return undefined
  const named = match[1] ?? fallback
  return Object.hasOwn(sections, named) ? (named as T) : undefined
}

/**
 * Which top-bar tab a path lights. A lead has no tab of its own and is opened
 * from both the list and the board, so its screen keeps Leads lit; the
 * settings areas belong to the menus, not to a tab, and light none.
 */
function tabFor(path: string): string | undefined {
  if (
    path === '/board' ||
    path === '/spam' ||
    path === FOLLOW_UPS_PATH ||
    path === UNFILED_PATH ||
    path === REPORTS_PATH ||
    path === DESK_PATH
  ) {
    return path
  }
  if (path === '/' || path.startsWith('/leads')) return '/'
  return undefined
}

type ScreenProps = Pick<AppShellProps, 'user' | 'onSignOut' | 'onSessionExpired' | 'onUserChanged'>

/**
 * Signs out as soon as it shows, whatever the top bar does: the way out no
 * host script can take away (ADR-0013). Once per visit, StrictMode included.
 */
function SignOutRoute({ onSignOut }: { onSignOut: () => void }) {
  const done = useRef(false)
  useEffect(() => {
    if (done.current) return
    done.current = true
    onSignOut()
  }, [onSignOut])
  return (
    <section className="screen">
      <p className="muted">{translate('shell', 'signingOut')}</p>
    </section>
  )
}

function screenFor(path: string, props: ScreenProps) {
  const { user, onSessionExpired } = props
  const isAdmin = user.role === 'admin'

  if (path === '/') {
    return <LeadList key="leads" isSpam={false} onSessionExpired={onSessionExpired} />
  }
  if (path === FOLLOW_UPS_PATH) {
    return <LeadList key="follow-ups" isSpam={false} followUps onSessionExpired={onSessionExpired} />
  }
  if (path === '/spam') {
    // Keyed apart from the funnel list so switching views resets its filters
    // rather than carrying a stage filter into a screen that has no stages.
    return <LeadList key="spam" isSpam onSessionExpired={onSessionExpired} />
  }
  if (path === UNFILED_PATH) {
    return <UnfiledEmail onSessionExpired={onSessionExpired} />
  }
  if (path === '/board') {
    return <FunnelBoard canConfigure={isAdmin} onSessionExpired={onSessionExpired} />
  }
  if (path === REPORTS_PATH) {
    return <Reports onSessionExpired={onSessionExpired} />
  }
  if (path === DESK_PATH) {
    return <Desk currentUserId={user.id} onSessionExpired={onSessionExpired} />
  }
  const settingsSection = sectionOf<SettingsSection>(
    SETTINGS_PATH.exec(path),
    SETTINGS_SECTIONS,
    isAdmin ? 'email' : 'notifications',
  )
  if (settingsSection !== undefined) {
    return (
      <Settings section={settingsSection} isAdmin={isAdmin} currentUserId={user.id} onSessionExpired={onSessionExpired} />
    )
  }
  if (path === ACCOUNT_PATH) {
    return (
      <Account
        onAccountChanged={(account) => props.onUserChanged?.({ ...user, name: account.name, email: account.email })}
        onSessionExpired={onSessionExpired}
      />
    )
  }
  const funnelSection = sectionOf<FunnelSection>(FUNNEL_PATH.exec(path), FUNNEL_SECTIONS, 'general')
  if (funnelSection !== undefined) {
    if (!isAdmin) {
      return (
        <section className="screen">
          <h1>{translate('shell', 'funnelSettings')}</h1>
          <AdminOnly />
        </section>
      )
    }
    return <FunnelSettings section={funnelSection} onSessionExpired={onSessionExpired} />
  }
  if (path === '/leads/new') {
    return <NewLead onSessionExpired={onSessionExpired} />
  }
  if (path === '/install') {
    return <InstallHelper />
  }
  if (path === SIGN_OUT_PATH) {
    return <SignOutRoute onSignOut={props.onSignOut} />
  }

  const match = LEAD_PATH.exec(path)
  if (match?.[1] !== undefined) {
    const id = Number(match[1])
    // A path can hold a number too large to be an id; the API would 404 on it
    // anyway, but not every such string survives Number() as an integer.
    if (Number.isSafeInteger(id) && id > 0) {
      return (
        <LeadDetail
          key={id}
          leadId={id}
          currentUserId={user.id}
          onSessionExpired={onSessionExpired}
        />
      )
    }
  }

  return (
    <section className="screen">
      <h1>{translate('shell', 'notFound')}</h1>
      <p>
        <Link to="/">{translate('shell', 'backToLeads')}</Link>
      </p>
    </section>
  )
}

/**
 * The in-app stand-in for push (push.ts): the live stream is held for as long as
 * the signed-in app is open, whichever screen is showing.
 */
function useInAppNotifications(): void {
  const [on, setOn] = useState(isInAppNotificationsOn)

  useEffect(() => onInAppNotificationsChange(() => setOn(isInAppNotificationsOn())), [])

  useEffect(() => {
    if (!on) return
    const controller = new AbortController()
    void runInAppNotifications(controller.signal)
    return () => controller.abort()
  }, [on])
}

export function AppShell({
  user,
  web = NO_HOST,
  signIn = NO_SIGN_IN,
  onSignOut,
  onSessionExpired,
  onUserChanged,
}: AppShellProps) {
  const path = usePath()
  useInAppNotifications()
  // Not at /sign-out: the page is about to go, and a host loaded there would
  // only be torn down again.
  const host = useHost({
    web: path === SIGN_OUT_PATH ? NO_HOST : web,
    issuer: signIn.issuer,
    clientId: signIn.clientId,
    user,
    onSignOut,
  })
  // Read once per mount: neither the browser nor the dismissal changes under us,
  // and re-checking on every render would re-run the user-agent sniffing.
  const [offerInstall, setOfferInstall] = useState(
    () => shouldOfferInstall() && !isInstallPromptDismissed(),
  )

  function handleDismissInstall() {
    dismissInstallPrompt()
    setOfferInstall(false)
  }

  const tab = tabFor(path)
  const overdue = useOverdueCount(path)
  const updateReady = useUpdateReady()
  const t = useT('shell')

  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="wordmark">
          Philo
        </Link>
        <nav className="topnav" aria-label={t('sections')}>
          <Link to="/" aria-current={tab === '/' ? 'page' : undefined}>
            {t('leads')}
          </Link>
          <Link to={FOLLOW_UPS_PATH} aria-current={tab === FOLLOW_UPS_PATH ? 'page' : undefined}>
            {t('followUps')}
            {overdue !== undefined && overdue > 0 && (
              <span className="badge" aria-label={t('overdue', { count: overdue })}>
                {overdue > 99 ? '99+' : overdue}
              </span>
            )}
          </Link>
          <Link to={DESK_PATH} aria-current={tab === DESK_PATH ? 'page' : undefined}>
            {t('desk')}
          </Link>
          <Link to="/board" aria-current={tab === '/board' ? 'page' : undefined}>
            {t('board')}
          </Link>
          <Link to={REPORTS_PATH} aria-current={tab === REPORTS_PATH ? 'page' : undefined}>
            {t('reports')}
          </Link>
          <Link to="/spam" aria-current={tab === '/spam' ? 'page' : undefined}>
            {t('spam')}
          </Link>
          <Link to={UNFILED_PATH} aria-current={tab === UNFILED_PATH ? 'page' : undefined}>
            {t('email')}
          </Link>
        </nav>
        <div className="topbar-actions">
          <FunnelSwitcher isAdmin={user.role === 'admin'} />
          <Link to="/leads/new" className="button-link new-lead" aria-label={t('newLead')}>
            <PlusIcon />
            <span className="new-lead-text">{t('newLead')}</span>
          </Link>
          {!host.replacesAccountMenu && <AccountMenu user={user} onSignOut={onSignOut} />}
          {host.slotRef !== null && <div ref={host.slotRef} className="host-slot" />}
        </div>
      </header>
      <main>
        {/* Always there, so a screen reader hears the notice arrive. It never
            reloads by itself: someone may be halfway through a note. */}
        <div role="status">
          {updateReady && (
            <p className="notice notice-warn shell-banner">
              <span>{t('updateReady')}</span>
              <button type="button" onClick={() => thisPage.reload()}>
                {t('updateReload')}
              </button>
            </p>
          )}
        </div>
        {offerInstall && path !== '/install' && (
          <p className="notice notice-warn shell-banner">
            <span>{t('installBanner')}</span>
            <Link to="/install">{t('installHow')}</Link>
            <button type="button" onClick={handleDismissInstall}>
              {translate('common', 'dismiss')}
            </button>
          </p>
        )}
        {screenFor(path, { user, onSignOut, onSessionExpired, onUserChanged })}
      </main>
    </div>
  )
}
