import { translate } from './i18n/index.ts'
import { isIosSafari, isStandalone } from './install.ts'
import { Link } from './router.tsx'

/**
 * The Add-to-Home-Screen walkthrough. iOS gets step-by-step instructions
 * because Safari offers no install prompt at all and hides the action three
 * taps deep; every other browser gets pointed at its own affordance.
 */
export function InstallHelper() {
  if (isStandalone()) {
    return (
      <section className="screen">
        <h1>{translate('install', 'title')}</h1>
        <p className="empty">
          {translate('install', 'installed')}
        </p>
        <p>
          <Link to="/">{translate('install', 'back')}</Link>
        </p>
      </section>
    )
  }

  return (
    <section className="screen">
      <h1>{translate('install', 'title')}</h1>
      {isIosSafari() ? <IosSteps /> : <GenericSteps />}
      <p>
        <Link to="/">{translate('install', 'back')}</Link>
      </p>
    </section>
  )
}

function IosSteps() {
  return (
    <div className="panel">
      <p>
        {translate('install', 'iosIntro')}
      </p>
      <ol className="steps">
        <li>
          {translate('install', 'tap')} <strong>{translate('install', 'share')}</strong> {translate('install', 'shareWhere')}
        </li>
        <li>
          {translate('install', 'scrollTap')} <strong>{translate('install', 'addHome')}</strong>.
        </li>
        <li>
          {translate('install', 'tap')} <strong>{translate('install', 'add')}</strong>. {translate('install', 'appears')}
        </li>
        <li>{translate('install', 'openIcon')}</li>
      </ol>
      <p className="muted">
        {translate('install', 'iosNote')}
      </p>
    </div>
  )
}

function GenericSteps() {
  return (
    <div className="panel">
      <p>
        {translate('install', 'genericA')} <strong>{translate('install', 'installApp')}</strong> /{' '}
        <strong>{translate('install', 'addHomeScreen')}</strong> {translate('install', 'inMenu')}
      </p>
      <p className="muted">
        {translate('install', 'optional')}
      </p>
    </div>
  )
}
