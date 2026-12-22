import type { ComponentType } from 'react'
import { useT } from './i18n/index.ts'
import type { User } from './auth.ts'
import { MonitorIcon, MoonIcon, SunIcon } from './icons.tsx'
import { Menu } from './Menu.tsx'
import { accountItemsFor } from './host.ts'
import { Link } from './router.tsx'
import { setTheme, THEMES, useTheme, type Theme } from './theme.ts'

const THEME_LABELS = { light: 'themeLight', dark: 'themeDark', system: 'themeSystem' } as const
const THEME_ICONS: Record<Theme, ComponentType> = { light: SunIcon, dark: MoonIcon, system: MonitorIcon }

function initials(user: User): string {
  const source = (user.name ?? user.email).trim()
  const words = source.split(/[\s@._-]+/).filter((word) => word !== '')
  const letters = words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : source.slice(0, 2)
  return letters.toUpperCase()
}

export interface AccountMenuProps {
  user: User
  onSignOut: () => void
}

/** Who is signed in, and everything that belongs to the person or the server rather than a funnel. */
export function AccountMenu({ user, onSignOut }: AccountMenuProps) {
  const theme = useTheme()
  const t = useT('shell')

  return (
    <Menu
      className="account-menu"
      triggerClassName="account-trigger"
      ariaLabel={t('account')}
      align="end"
      label={<span className="avatar" aria-hidden="true">{initials(user)}</span>}
    >
      {(close) => (
        <>
          <div className="menu-identity">
            {user.name !== null && <p className="menu-identity-name">{user.name}</p>}
            <p className="muted">{user.email}</p>
          </div>
          <hr className="menu-rule" />
          <div className="theme-picker" role="group" aria-label={t('theme')}>
            {THEMES.map((option) => {
              const ThemeIcon = THEME_ICONS[option]
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={theme === option}
                  onClick={() => setTheme(option)}
                >
                  <ThemeIcon />
                  <span>{t(THEME_LABELS[option])}</span>
                </button>
              )
            })}
          </div>
          <hr className="menu-rule" />
          {/* The same entries a host script gets as `accountItems` (ADR-0013). */}
          {accountItemsFor(user.role).map((item) => (
            <Link key={item.path} to={item.path} className="menu-item" onClick={close}>
              <span className="menu-item-text">{item.label}</span>
            </Link>
          ))}
          <hr className="menu-rule" />
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              close()
              onSignOut()
            }}
          >
            <span className="menu-item-text">{t('signOut')}</span>
          </button>
        </>
      )}
    </Menu>
  )
}
