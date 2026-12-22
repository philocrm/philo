import { translate } from './i18n/index.ts'
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  apiErrorMessage,
  fetchLeadChannels,
  sendLeadChat,
  setLeadChannelAddress,
  telegramStartLink,
  type LeadChannel,
} from './api.ts'
import { channelName } from './format.ts'
import { useResource } from './useResource.ts'

const MAX_CHAT_LENGTH = 4096

export interface LeadChatsProps {
  leadId: number
  /** Bumped when the thread changes, so a newly started chat shows its box. */
  version: number
  onSent: () => void
}

/**
 * Chat channels on the lead page — ADR-0034, roadmap 13.2. Nothing shows
 * unless the business connected one. A channel the lead must start offers a
 * link to send them; once they are on it, a box to write there.
 */
export function LeadChats({ leadId, version, onSent }: LeadChatsProps) {
  const load = useCallback((signal: AbortSignal) => fetchLeadChannels(leadId, signal), [leadId])
  const channels = useResource(load)
  const { refresh } = channels
  useEffect(() => {
    if (version > 0) refresh()
  }, [version, refresh])
  if (channels.data === undefined || channels.data.length === 0) return null
  return (
    <div className="lead-chats">
      {channels.data.map((channel) => (
        <ChatChannel key={channel.channel} leadId={leadId} channel={channel} onSent={onSent} />
      ))}
    </div>
  )
}

function ChatChannel({ leadId, channel, onSent }: { leadId: number; channel: LeadChannel; onSent: () => void }) {
  const name = channelName(channel.channel)
  const title = name.charAt(0).toUpperCase() + name.slice(1)
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(undefined)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [link, setLink] = useState<string | undefined>(undefined)
  const [address, setAddress] = useState('')

  async function handleAddress() {
    setBusy(true)
    setError(undefined)
    try {
      await setLeadChannelAddress(leadId, channel.channel, address.trim())
      onSent()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  async function handleSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || body.trim() === '') return
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const stored = await sendLeadChat(leadId, channel.channel, body)
      setBody('')
      if (stored.status === 'draft') setNotice(translate('chats', 'savedDraft'))
      onSent()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  async function handleLink() {
    setBusy(true)
    setError(undefined)
    try {
      setLink(await telegramStartLink(leadId))
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  const errorNotice = error !== undefined && (
    <p className="notice notice-error" role="alert">
      {apiErrorMessage(error)}
    </p>
  )

  if (channel.optedOut) {
    return (
      <section className="lead-chat" aria-label={name}>
        <h3>{title}</h3>
        <p className="hint">{translate('chats', 'optedOut', { channel: name })}</p>
      </section>
    )
  }

  if (channel.address === null) {
    return (
      <section className="lead-chat" aria-label={name}>
        <h3>{title}</h3>
        {channel.capabilities.firstContact === 'lead_first' ? (
          <>
            <p className="hint">{translate('chats', 'startHint')}</p>
            {link === undefined ? (
              channel.channel === 'telegram' && (
                <button type="button" className="secondary" disabled={busy} onClick={() => void handleLink()}>
                  {translate('chats', 'startLink')}
                </button>
              )
            ) : (
              <p className="chat-link">
                <code>{link}</code>{' '}
                <button type="button" className="link-button" onClick={() => void navigator.clipboard?.writeText(link)}>
                  {translate('chats', 'copy')}
                </button>
              </p>
            )}
          </>
        ) : (
          <form
            className="chat-address"
            aria-label={translate('chats', 'addressOn', { name })}
            onSubmit={(event) => {
              event.preventDefault()
              void handleAddress()
            }}
          >
            <label className="field">
              <span className="field-label">{translate('chats', 'theirAddressOn', { channel: name })}</span>
              <input
                value={address}
                maxLength={320}
                placeholder="+15550100"
                onChange={(event) => setAddress(event.target.value)}
              />
            </label>
            <button type="submit" className="secondary" disabled={busy || address.trim() === ''}>
              {translate('chats', 'save')}
            </button>
          </form>
        )}
        {errorNotice}
      </section>
    )
  }

  return (
    <section className="lead-chat" aria-label={name}>
      <h3>{title}</h3>
      <form className="message-form" aria-label={translate('chats', 'writeOn', { name })} onSubmit={handleSend}>
        <label className="field">
          <span className="field-label">{translate('chats', 'message')}</span>
          <textarea
            value={body}
            rows={3}
            maxLength={MAX_CHAT_LENGTH}
            onChange={(event) => setBody(event.target.value)}
          />
        </label>
        {errorNotice}
        {notice !== undefined && (
          <p className="notice notice-ok" role="status">
            {notice}
          </p>
        )}
        <div className="settings-actions">
          <button type="submit" disabled={busy || body.trim() === ''}>
            {busy ? translate('chats', 'sending') : translate('chats', 'sendOn', { name })}
          </button>
        </div>
      </form>
    </section>
  )
}
