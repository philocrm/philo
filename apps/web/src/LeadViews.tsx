import { translate } from './i18n/index.ts'
import { useState, type FormEvent } from 'react'
import { createView, deleteView, MAX_VIEW_NAME_LENGTH, updateView, viewErrorMessage, type SavedView } from './api.ts'
import { Menu } from './Menu.tsx'

/** What the list is showing now, as a view would store it. */
export interface CurrentSearch {
  query: string
  sort: SavedView['sort']
  order: SavedView['order']
}

export interface LeadViewsProps {
  views: SavedView[] | undefined
  current: CurrentSearch
  /** The view opened last, so a change to its search can be saved back to it. */
  openedId: number | undefined
  /** False while the box holds a mistake: a search that does not run is not worth saving. */
  savable: boolean
  onOpen: (view: SavedView | undefined) => void
  /** After a save, rename or delete: the list to show and the view to treat as open. */
  onChanged: (openedId: number | undefined) => void
}

type Editing = { mode: 'new' } | { mode: 'rename'; view: SavedView } | undefined

export function sameSearch(view: Pick<SavedView, 'query' | 'sort' | 'order'>, current: CurrentSearch): boolean {
  return view.query === current.query && view.sort === current.sort && view.order === current.order
}

/**
 * Saved views — ADR-0024: one-click tabs above the lead list, each a search
 * and a sort. The tab whose search matches the box is the selected one, so
 * typing away from a view deselects it rather than silently editing it.
 */
export function LeadViews({ views, current, openedId, savable, onOpen, onChanged }: LeadViewsProps) {
  const [editing, setEditing] = useState<Editing>(undefined)
  const [name, setName] = useState('')
  const [shared, setShared] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const list = views ?? []
  const allSelected = current.query === '' && current.sort === null
  const selected = list.find((view) => sameSearch(view, current))
  const opened = list.find((view) => view.id === openedId)
  // A view was opened and its search changed since: offer to keep the change.
  const changedOpened = opened !== undefined && opened.canEdit && selected === undefined ? opened : undefined
  const offerSave = savable && !allSelected && selected === undefined

  function startNew() {
    setEditing({ mode: 'new' })
    setName('')
    setShared(false)
    setError(undefined)
  }

  function startRename(view: SavedView) {
    setEditing({ mode: 'rename', view })
    setName(view.name)
    setShared(view.shared)
    setError(undefined)
  }

  async function run(action: () => Promise<number | undefined>) {
    setBusy(true)
    setError(undefined)
    try {
      const id = await action()
      setEditing(undefined)
      onChanged(id)
    } catch (caught) {
      setError(viewErrorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (editing === undefined) return
    if (editing.mode === 'new') {
      void run(async () => (await createView({ name, ...current, shared })).id)
    } else {
      const view = editing.view
      void run(async () =>
        (await updateView(view.id, { name, ...(view.mine && shared !== view.shared ? { shared } : {}) })).id,
      )
    }
  }

  return (
    <div className="lead-views">
      <nav className="view-tabs" aria-label={translate('views', 'title')}>
        <button
          type="button"
          className="view-tab"
          aria-pressed={allSelected}
          onClick={() => onOpen(undefined)}
        >
          {translate('views', 'all')}
        </button>
        {list.map((view) => {
          const isSelected = selected?.id === view.id
          return (
            <span key={view.id} className="view-tab-group">
              <button
                type="button"
                className="view-tab"
                aria-pressed={isSelected}
                title={view.shared ? translate('views', 'sharedAll') : translate('views', 'private')}
                onClick={() => onOpen(view)}
              >
                {view.name}
                {view.shared && (
                  <>
                    {' '}
                    <span className="view-tab-badge">{translate('views', 'shared')}</span>
                  </>
                )}
              </button>
              {isSelected && view.canEdit && (
                <Menu label="⋯" ariaLabel={translate('common', 'optionsFor', { name: view.name })} triggerClassName="view-tab-menu" align="start">
                  {(close) => (
                    <>
                      <button
                        type="button"
                        className="menu-item"
                        onClick={() => {
                          close()
                          startRename(view)
                        }}
                      >
                        {translate('views', 'rename')}
                      </button>
                      <button
                        type="button"
                        className="menu-item"
                        onClick={() => {
                          close()
                          void run(async () => {
                            await deleteView(view.id)
                            return undefined
                          })
                        }}
                      >
                        {translate('views', 'delete')}
                      </button>
                    </>
                  )}
                </Menu>
              )}
            </span>
          )
        })}
        {changedOpened !== undefined && savable && (
          <button
            type="button"
            className="view-action"
            disabled={busy}
            onClick={() =>
              void run(async () => (await updateView(changedOpened.id, { ...current })).id)
            }
          >
            {translate('views', 'saveTo', { name: changedOpened.name })}
          </button>
        )}
        {offerSave && editing === undefined && (
          <button type="button" className="view-action" onClick={startNew}>
            {changedOpened !== undefined ? translate('views', 'saveNew') : translate('views', 'save')}
          </button>
        )}
      </nav>

      {editing !== undefined && (
        <form
          className="view-form"
          onSubmit={handleSubmit}
          aria-label={editing.mode === 'new' ? translate('views', 'save') : translate('views', 'renameTitle')}
        >
          <label className="field">
            <span className="field-label">{translate('views', 'name')}</span>
            <input
              value={name}
              maxLength={MAX_VIEW_NAME_LENGTH}
              required
              autoFocus
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          {(editing.mode === 'new' || editing.view.mine) && (
            <label className="check">
              <input type="checkbox" checked={shared} onChange={(event) => setShared(event.target.checked)} />
              <span>{translate('views', 'share')}</span>
            </label>
          )}
          <div className="view-form-actions">
            <button type="submit" className="primary" disabled={busy || name.trim() === ''}>
              {busy
                ? translate('views', 'saving')
                : editing.mode === 'new'
                  ? translate('views', 'save')
                  : translate('views', 'saveShort')}
            </button>
            <button type="button" disabled={busy} onClick={() => setEditing(undefined)}>
              {translate('views', 'cancel')}
            </button>
          </div>
        </form>
      )}

      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}
