import { translate } from './i18n/index.ts'
import { listedLeadCount, useFunnels, useSelectedFunnel } from './FunnelPicker.tsx'
import { CheckIcon, ChevronDownIcon } from './icons.tsx'
import { Menu } from './Menu.tsx'
import { Link } from './router.tsx'

/**
 * The working funnel, chosen once in the top bar for every screen scoped to
 * one — the board, the lead list, a new lead, the funnel's own settings.
 */
export function FunnelSwitcher({ isAdmin }: { isAdmin: boolean }) {
  const funnels = useFunnels()
  const [selectedId, select] = useSelectedFunnel(funnels.data)
  const list = funnels.data ?? []
  const selected = list.find((funnel) => funnel.id === selectedId)

  return (
    <Menu
      className="funnel-switcher"
      triggerClassName="switcher-trigger"
      ariaLabel={
        selected === undefined
          ? translate('funnelSwitcher', 'funnel')
          : translate('funnelSwitcher', 'named', { name: selected.name })
      }
      // Only while loading: after a failure the menu still leads to the settings.
      disabled={funnels.data === undefined && funnels.error === undefined}
      align="end"
      // The counts move with every lead that arrives or leaves, and the top bar
      // outlives every screen, so they are read again each time they are shown.
      onOpen={funnels.refresh}
      label={
        <>
          <span className="switcher-caption">{translate('funnelSwitcher', 'funnel')}</span>
          <span className="switcher-name">{selected?.name ?? '…'}</span>
          <ChevronDownIcon />
        </>
      }
    >
      {(close) => (
        <>
          <p className="menu-heading">{translate('funnelSwitcher', 'switch')}</p>
          {funnels.error !== undefined && (
            <button type="button" className="menu-item" onClick={funnels.reload}>
              <span className="menu-check" />
              <span className="menu-item-text">{translate('funnelSwitcher', 'loadFailed')}</span>
            </button>
          )}
          <ul className="menu-list">
            {list.map((funnel) => (
              <li key={funnel.id}>
                <button
                  type="button"
                  className="menu-item"
                  aria-current={funnel.id === selectedId ? 'true' : undefined}
                  onClick={() => {
                    select(funnel.id)
                    close()
                  }}
                >
                  <span className="menu-check">{funnel.id === selectedId && <CheckIcon />}</span>
                  <span className="menu-item-text">{funnel.name}</span>
                  <span className="menu-item-meta numeric">{listedLeadCount(funnel)}</span>
                </button>
              </li>
            ))}
          </ul>
          {/* Funnels are configuration — ADR-0012. */}
          {isAdmin && (
            <>
              <hr className="menu-rule" />
              <Link to="/funnel" className="menu-item" onClick={close}>
                <span className="menu-check" />
                <span className="menu-item-text">{translate('funnelSwitcher', 'settings')}</span>
              </Link>
              <Link to="/settings/funnels" className="menu-item" onClick={close}>
                <span className="menu-check" />
                <span className="menu-item-text">{translate('funnelSwitcher', 'addRemove')}</span>
              </Link>
            </>
          )}
        </>
      )}
    </Menu>
  )
}
