import { translate } from './i18n/index.ts'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  apiErrorMessage,
  chatReplyErrorMessage,
  claimConversation,
  closeChat,
  fetchAiEnabled,
  fetchChat,
  fetchDesk,
  fetchSavedReplies,
  releaseConversation,
  renderSavedReply,
  replyToChat,
  sayTyping,
  streamChat,
  suggestChatReply,
  streamDesk,
  type ChatMessage,
  type DeskItem,
  type DeskPerson,
} from './api.ts'
import { channelName, formatElapsed } from './format.ts'
import { aiRequestMessage } from './LeadBrief.tsx'
import { holdStream } from './live.ts'
import { Link } from './router.tsx'
import { useRefreshOn, useResource, useSessionGuard } from './useResource.ts'

// The desk — ADR-0038, roadmap 17.2. Every open conversation in one place:
// leads whose last message came in unanswered, and open website chats. A
// claim says "I've got this one" and stops nobody.

export const DESK_PATH = '/desk'

/** Typing hints fade after this long without another. */
const TYPING_MS = 4_000
/** Our own typing hint goes out at most this often. */
const TYPING_EVERY_MS = 3_000

function chatFromLocation(): number | undefined {
  const raw = new URLSearchParams(window.location.search).get('chat')
  const id = Number(raw)
  return raw !== null && Number.isSafeInteger(id) && id > 0 ? id : undefined
}

function itemTitle(item: DeskItem): string {
  return (
    item.name ??
    (item.leadId === null ? translate('desk', 'websiteVisitor') : translate('desk', 'leadNumber', { id: item.leadId }))
  )
}

export function Desk({ currentUserId, onSessionExpired }: { currentUserId: number; onSessionExpired: () => void }) {
  const load = useCallback((signal: AbortSignal) => fetchDesk(signal), [])
  const desk = useResource(load)
  useSessionGuard(desk.error, onSessionExpired)
  const [people, setPeople] = useState<DeskPerson[] | undefined>(undefined)
  const [typing, setTyping] = useState<Record<string, string>>({})
  const [selected, setSelected] = useState<string | undefined>(() => {
    const chat = chatFromLocation()
    return chat === undefined ? undefined : `chat:${chat}`
  })
  const refresh = useRef(desk.refresh)
  refresh.current = desk.refresh

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const later = () => {
      timer ??= setTimeout(() => {
        timer = undefined
        refresh.current()
      }, 250)
    }
    const fades = new Map<string, ReturnType<typeof setTimeout>>()
    void holdStream(
      (signal) =>
        streamDesk((event) => {
          if (event.type === 'presence') setPeople(event.people)
          else if (event.type === 'changed' || event.type === 'claim') later()
          else if (event.type === 'typing' && event.userId !== currentUserId) {
            setTyping((now) => ({ ...now, [event.key]: event.name }))
            clearTimeout(fades.get(event.key))
            fades.set(
              event.key,
              setTimeout(() => {
                setTyping(({ [event.key]: _gone, ...rest }) => rest)
              }, TYPING_MS),
            )
          }
        }, signal),
      controller.signal,
      () => refresh.current(),
    )
    return () => {
      controller.abort()
      clearTimeout(timer)
      for (const fade of fades.values()) clearTimeout(fade)
    }
  }, [currentUserId])

  const items = desk.data?.items ?? []
  const others = (people ?? desk.data?.people ?? []).filter((person) => person.userId !== currentUserId)
  const current = items.find((item) => item.key === selected)
  const selectedChat = selected?.startsWith('chat:') === true ? Number(selected.slice(5)) : undefined

  return (
    <section className="screen screen-wide desk">
      <div className="screen-head">
        <h1>{translate('desk', 'title')}</h1>
        <p className="muted" aria-live="polite">
          {others.length === 0
            ? translate('desk', 'onlyYou')
            : translate('desk', 'alsoHere', { names: others.map((person) => person.name).join(', ') })}
        </p>
      </div>
      {desk.error !== undefined && desk.data === undefined ? (
        <p className="notice notice-error" role="alert">
          {apiErrorMessage(desk.error)}
        </p>
      ) : (
        <div className="desk-layout">
          <ul className="desk-list" aria-label={translate('desk', 'openConversations')} aria-busy={desk.loading}>
            {desk.data !== undefined && items.length === 0 && (
              <li className="empty">{translate('desk', 'nothingWaiting')}</li>
            )}
            {items.map((item) => (
              <li key={item.key}>
                <button
                  type="button"
                  className="desk-item"
                  aria-current={item.key === selected ? 'true' : undefined}
                  onClick={() => setSelected(item.key)}
                >
                  <span className="desk-item-head">
                    <strong>{itemTitle(item)}</strong>
                    <span className="muted">{formatElapsed(item.lastAt)}</span>
                  </span>
                  <span className="desk-item-preview">{item.preview}</span>
                  <span className="desk-item-tags">
                    <span className="tag">{channelName(item.channel)}</span>
                    {item.waiting && <span className="tag tag-accent">{translate('desk', 'waiting')}</span>}
                    {item.claim !== null && (
                      <span className="tag">
                        {item.claim.userId === currentUserId ? translate('desk', 'yours') : translate('desk', 'hasIt', { name: item.claim.name })}
                      </span>
                    )}
                    {typing[item.key] !== undefined && (
                      <span className="muted">{translate('desk', 'writing', { name: typing[item.key] ?? '' })}</span>
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <div className="desk-pane">
            {selectedChat !== undefined ? (
              <ChatPane
                key={selectedChat}
                chatId={selectedChat}
                item={current}
                currentUserId={currentUserId}
                colleagueTyping={selected === undefined ? undefined : typing[selected]}
                onChanged={desk.refresh}
                onClosed={() => {
                  setSelected(undefined)
                  desk.refresh()
                }}
              />
            ) : current !== undefined ? (
              <LeadPane item={current} currentUserId={currentUserId} onChanged={desk.refresh} />
            ) : (
              <p className="empty">{translate('desk', 'pickOne')}</p>
            )}
          </div>
        </div>
      )}
    </section>
  )
}

function ClaimButton({
  item,
  kind,
  id,
  currentUserId,
  onChanged,
}: {
  item: DeskItem | undefined
  kind: 'lead' | 'chat'
  id: number
  currentUserId: number
  onChanged: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const mine = item?.claim?.userId === currentUserId
  async function toggle() {
    setBusy(true)
    setError(undefined)
    try {
      if (mine) await releaseConversation(kind, id)
      else await claimConversation(kind, id)
      onChanged()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <button type="button" className="secondary" disabled={busy} onClick={() => void toggle()}>
        {mine
          ? translate('desk', 'letGo')
          : item?.claim != null
            ? translate('desk', 'takeOver', { name: item.claim.name })
            : translate('desk', 'gotThis')}
      </button>
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {apiErrorMessage(error)}
        </p>
      )}
    </>
  )
}

function LeadPane({
  item,
  currentUserId,
  onChanged,
}: {
  item: DeskItem
  currentUserId: number
  onChanged: () => void
}) {
  return (
    <div className="panel desk-conversation">
      <div className="desk-conversation-head">
        <h2>{itemTitle(item)}</h2>
        <ClaimButton item={item} kind="lead" id={item.leadId!} currentUserId={currentUserId} onChanged={onChanged} />
      </div>
      <p className="desk-quote">{item.preview}</p>
      <p>
        <Link to={`/leads/${item.leadId}`}>{translate('desk', 'answerOnLead')}</Link>
        {translate('desk', 'answerWhere')}
      </p>
    </div>
  )
}

function ChatPane({
  chatId,
  item,
  currentUserId,
  colleagueTyping,
  onChanged,
  onClosed,
}: {
  chatId: number
  item: DeskItem | undefined
  currentUserId: number
  colleagueTyping: string | undefined
  onChanged: () => void
  onClosed: () => void
}) {
  const load = useCallback((signal: AbortSignal) => fetchChat(chatId, signal), [chatId])
  const chat = useResource(load)
  const { refresh } = chat
  // Whether the visitor is on the page and the AI has stepped back change with the talk.
  useRefreshOn(item?.lastAt, refresh)
  const [live, setLive] = useState<ChatMessage[]>([])
  const [visitorTyping, setVisitorTyping] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const lastTyping = useRef(0)
  const repliesLoad = useCallback((signal: AbortSignal) => fetchSavedReplies(signal), [])
  const replies = useResource(repliesLoad)
  const aiLoad = useCallback((signal: AbortSignal) => fetchAiEnabled(signal), [])
  const ai = useResource(aiLoad)
  const [aiError, setAiError] = useState<unknown>(undefined)

  useEffect(() => {
    const controller = new AbortController()
    let fade: ReturnType<typeof setTimeout> | undefined
    void holdStream(
      (signal) =>
        streamChat(
          chatId,
          (event) => {
            if (event.type === 'message') {
              setLive((now) => (now.some((one) => one.id === event.message.id) ? now : [...now, event.message]))
              setVisitorTyping(false)
            } else if (event.type === 'typing' && event.who === 'visitor') {
              setVisitorTyping(true)
              clearTimeout(fade)
              fade = setTimeout(() => setVisitorTyping(false), TYPING_MS)
            }
          },
          signal,
        ),
      controller.signal,
      refresh,
    )
    return () => {
      controller.abort()
      clearTimeout(fade)
    }
  }, [chatId, refresh])

  const stored = chat.data?.messages ?? []
  const messages = [...stored, ...live.filter((one) => !stored.some((kept) => kept.id === one.id))]
  const leadId = chat.data?.chat.leadId ?? item?.leadId ?? null

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const body = text.trim()
    if (body === '') return
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const sent = await replyToChat(chatId, body)
      setText('')
      if (sent.status === 'draft') setNotice(translate('desk', 'savedDraft'))
      onChanged()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  async function insert(id: number) {
    try {
      const filled = await renderSavedReply(id, leadId)
      setText((now) => (now.trim() === '' ? filled : `${now.trimEnd()}\n\n${filled}`))
    } catch (caught) {
      setError(caught)
    }
  }

  /** ADR-0038, 17.3: the AI proposes; a person reads, edits and sends. */
  async function suggest() {
    setBusy(true)
    setAiError(undefined)
    try {
      const proposed = await suggestChatReply(chatId)
      setText((now) => (now.trim() === '' ? proposed : `${now.trimEnd()}\n\n${proposed}`))
    } catch (caught) {
      setAiError(caught)
    } finally {
      setBusy(false)
    }
  }

  function typed(value: string) {
    setText(value)
    const now = Date.now()
    if (now - lastTyping.current > TYPING_EVERY_MS) {
      lastTyping.current = now
      sayTyping(chatId)
    }
  }

  async function close() {
    try {
      await closeChat(chatId)
      onClosed()
    } catch (caught) {
      setError(caught)
    }
  }

  return (
    <div className="panel desk-conversation">
      <div className="desk-conversation-head">
        <h2>{item === undefined ? translate('desk', 'websiteChat') : itemTitle(item)}</h2>
        <ClaimButton item={item} kind="chat" id={chatId} currentUserId={currentUserId} onChanged={onChanged} />
        <button type="button" className="secondary" onClick={() => void close()}>
          {translate('desk', 'closeChat')}
        </button>
      </div>
      <p className="muted">
        {leadId !== null ? (
          <Link to={`/leads/${leadId}`}>{translate('desk', 'openLead')}</Link>
        ) : (
          translate('desk', 'anonymous')
        )}
        {chat.data !== undefined &&
          ` · ${chat.data.chat.watched ? translate('desk', 'onPage') : translate('desk', 'notOnPage')}`}
        {chat.data?.chat.aiPaused === true && ` · ${translate('desk', 'aiStopped')}`}
      </p>
      {chat.error !== undefined && (
        <p className="notice notice-error" role="alert">
          {apiErrorMessage(chat.error)}
        </p>
      )}
      <ol className="desk-messages" aria-label={translate('desk', 'messages')}>
        {messages.map((message) => (
          <li key={message.id} className={message.direction === 'in' ? 'desk-in' : 'desk-out'}>
            {message.body}
          </li>
        ))}
      </ol>
      <p className="muted desk-typing" aria-live="polite">
        {visitorTyping
          ? translate('desk', 'typing')
          : colleagueTyping !== undefined
            ? translate('desk', 'writing', { name: colleagueTyping })
            : ''}
      </p>
      <form className="desk-reply" onSubmit={(event) => void send(event)}>
        {(replies.data?.length ?? 0) > 0 && (
          <label className="field">
            <span className="field-label">{translate('desk', 'savedReply')}</span>
            <select
              value=""
              onChange={(event) => {
                if (event.target.value !== '') void insert(Number(event.target.value))
              }}
            >
              <option value="">{translate('desk', 'insertSaved')}</option>
              {replies.data!.map((reply) => (
                <option key={reply.id} value={reply.id}>
                  {reply.title}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          <span className="field-label">{translate('desk', 'reply')}</span>
          <textarea rows={3} maxLength={4000} value={text} onChange={(event) => typed(event.target.value)} />
        </label>
        {error !== undefined && (
          <p className="notice notice-error" role="alert">
            {chatReplyErrorMessage(error)}
          </p>
        )}
        {notice !== undefined && (
          <p className="notice" role="status">
            {notice}
          </p>
        )}
        {aiError !== undefined && (
          <p className="notice notice-error" role="alert">
            {aiRequestMessage(aiError)}
          </p>
        )}
        <div className="settings-actions">
          <button type="submit" disabled={busy || text.trim() === ''}>
            {translate('desk', 'send')}
          </button>
          {ai.data === true && (
            <button type="button" className="secondary" disabled={busy} onClick={() => void suggest()}>
              {translate('desk', 'suggest')}
            </button>
          )}
        </div>
      </form>
    </div>
  )
}
