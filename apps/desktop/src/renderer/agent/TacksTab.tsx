import { useWidgetShortcut, useEffectiveBindings } from "../shortcuts/bindings-context";
import { resolveAccelerator } from "../shortcuts/match";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowDown, Check, CheckCheck, ChevronDown, ChevronRight, Mail, MailCheck, Plus, RotateCcw, SquareArrowOutUpRight, X } from 'lucide-react'
import { TACK_BODY_LIMIT, tackMark, type TackReply, type TackView } from '../../shared/agent-activity'
import { formatTimecode } from '../frames'
import { groupDisplayName, groupOrdinals } from '../lib/layerName'
import { useProjectStore } from '../state/projectStore'
import { AppIcon } from '@/components/AppIcon'
import { AppTooltip, AppTooltipGroup } from '@/components/AppTooltip'
import { useAgentActivity } from './activityStore'
import { tackClosedKey, tackClosedOpenByDefault, tackGroupKey, tackGroupOpenByDefault, tackRowKey } from './expansion'
import { releaseFocus, setReviewFocus, setReviewHover, useReviewFocus } from './reviewFocus'
import { groupTacks, tackMoveKey, tackUnplacedReason } from './tackModel'
import { convertTackToMarker, deleteTacks, replyToTack, setTackStatus } from './tackActions'
import { TACK_MARK_ICON } from './tackIcons'
import { openTackCompose } from './tackCompose'
import { locate } from './locate'
import { JumpButton } from './JumpButton'

const NO_TACKS: TackView[] = []

/** One message of a tack's conversation: who wrote it and, on the user's,
 *  whether an agent has read it. Consecutive messages from the same sender
 *  omit the repeated author label; each user message still carries its own
 *  seen state at the bottom-right so per-message delivery stays explicit. */
function Message({ author, body, client, seen, grouped }: Pick<TackReply, 'author' | 'body' | 'client'> & {
  seen: boolean
  grouped: boolean
}) {
  const { t } = useTranslation()
  const who = author === 'user' ? t('tacks.you') : client ?? t('tacks.agent')
  const seenLabel = t(seen ? 'tacks.awaiting_agent_seen' : 'tacks.awaiting_agent_unseen')
  return <li className="agent-tack-message" data-author={author} data-grouped={grouped || undefined}>
    {!grouped && <div className="agent-tack-message-head">
      <span className="agent-tack-message-author">{who}</span>
    </div>}
    <div className="agent-tack-message-body">
      <p>{body}</p>
      {author === 'user' && (
        <AppTooltip label={seenLabel}>
          <span className="agent-tack-message-seen" data-seen={seen || undefined} role="img" aria-label={seenLabel}>
            <AppIcon icon={seen ? MailCheck : Mail} size="body" aria-hidden />
          </span>
        </AppTooltip>
      )}
    </div>
  </li>
}

/** The user's next message on a tack. Drafts persist per tack in the panel
 *  store across accordion switches and tab changes; Ctrl/Cmd+Enter sends.
 *  A refused send keeps the draft. */
function ReplyBox({ id, onSent, leadingAction }: { id: string; onSent: () => void; leadingAction?: ReactNode }) {
  const { t } = useTranslation()
  const replyKey = useWidgetShortcut("replyToTack")
  const binding = useEffectiveBindings("replyToTack")
  const text = useAgentActivity(s => s.tackDrafts[id] ?? '')
  const setDraft = useAgentActivity(s => s.setTackDraft)
  const [sending, setSending] = useState(false)
  const canSend = text.trim() !== '' && !sending
  const send = async () => {
    if (!canSend) return
    const body = text
    setSending(true)
    if (await replyToTack(id, body)) {
      setDraft(id, '')
      onSent()
    }
    setSending(false)
  }
  return <div className="agent-tack-reply">
    <textarea className="app-input" data-testid="tack-reply-text" rows={2} value={text} maxLength={TACK_BODY_LIMIT}
      placeholder={binding ? t('tacks.reply_placeholder', { keys: resolveAccelerator(binding) }) : t('tacks.reply')} aria-label={t('tacks.reply')} onChange={e => setDraft(id, e.target.value)}
      onKeyDown={e => { if (replyKey(e.nativeEvent)) { e.preventDefault(); void send() } }} />
    <div className="agent-tack-reply-actions">
      {leadingAction}
      <button type="button" className="agent-tack-reply-send" disabled={!canSend} onClick={() => void send()}>{t('tacks.reply_send')}</button>
    </div>
  </div>
}

const THREAD_BOTTOM_SLOP_PX = 16

/** One tack's scrollable conversation + reply box. Opens pinned to the latest
 *  message, stays pinned as new messages arrive while at the bottom (and always
 *  jumps to the bottom when the user sends), and floats a Back-to-latest pill
 *  while scrolled up. */
function TackConversation({ tack, leadingAction }: { tack: TackView; leadingAction?: ReactNode }) {
  const { t } = useTranslation()
  const threadRef = useRef<HTMLOListElement>(null)
  const followingRef = useRef(true)
  const [atBottom, setAtBottom] = useState(true)

  const items = useMemo(() => [
    tack.author === 'agent'
      ? { author: 'agent' as const, body: tack.body.trim() || t('tacks.no_body'), client: tack.client, seen: false }
      : { author: 'user' as const, body: tack.body.trim() || tack.label, client: null, seen: tack.seen_at !== null },
    ...tack.replies.map(r => ({ author: r.author, body: r.body, client: r.client, seen: r.seen_at !== null })),
  ], [tack.author, tack.body, tack.client, tack.label, tack.seen_at, tack.replies, t])

  const isNearBottom = (el: HTMLElement) => el.scrollHeight - el.clientHeight - el.scrollTop < THREAD_BOTTOM_SLOP_PX

  const syncBottom = () => {
    const el = threadRef.current
    if (!el) return
    const near = isNearBottom(el)
    followingRef.current = near
    setAtBottom(near)
  }

  const jumpToLatest = () => {
    const el = threadRef.current
    followingRef.current = true
    setAtBottom(true)
    if (el) el.scrollTop = el.scrollHeight
  }

  useLayoutEffect(() => {
    const el = threadRef.current
    if (!el) return
    if (followingRef.current) {
      el.scrollTop = el.scrollHeight
      setAtBottom(true)
    } else {
      setAtBottom(isNearBottom(el))
    }
  }, [items.length])

  useEffect(() => {
    const el = threadRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (followingRef.current) el.scrollTop = el.scrollHeight
      else setAtBottom(isNearBottom(el))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  return <>
    <div className="agent-tack-thread-wrap" data-scrolled={!atBottom || undefined}>
      <AppTooltipGroup>
        <ol className="agent-tack-thread" ref={threadRef} onScroll={syncBottom}>
          {items.map((m, i) => {
            const prev = i > 0 ? items[i - 1] : undefined
            const grouped = prev !== undefined && prev.author === m.author && prev.client === m.client
            return <Message key={i} author={m.author} body={m.body} client={m.client} seen={m.seen} grouped={grouped} />
          })}
        </ol>
      </AppTooltipGroup>
      {!atBottom && <button type="button" className="agent-latest agent-tack-latest" data-testid="tack-thread-latest" onClick={jumpToLatest}>
        <AppIcon icon={ArrowDown} size="caption" aria-hidden />{t('agent_panel.latest')}</button>}
    </div>
    <ReplyBox id={tack.id} onSent={jumpToLatest} leadingAction={leadingAction} />
  </>
}

/** The Tacks tab of the shared agent panel: the user's own tacks first, then
 *  what agents tacked on for review, grouped by the work session that left
 *  them. Each opens to its conversation and a reply box. Locate is the editor's alone
 *  (docs/mcp.md#agent-panel-and-lifecycle); everything else is the same in both
 *  layouts.
 *
 *  Resolving or dismissing is a decision, not a toggle: the tack leaves its
 *  group's open list for the group's "closed" section (collapsed while the
 *  group still has open tacks), where it reads its status and can be
 *  reopened. The status is the user's answer to the agent (it reads
 *  `project://tacks`), so clearing — which drops the answer too — is tidying
 *  up, offered on the closed section only.
 *
 *  A row's click focuses its tack (the review focus, shared with the
 *  timelines: its chip, its range, the clip it follows), and hovering it
 *  outlines its chip. A tack whose composition is gone sorts to the foot of
 *  its list; it can only be closed or cleared. */
export function TacksTab({ editor }: { editor: boolean }) {
  const { t } = useTranslation()
  const tacks = useAgentActivity(s => s.snapshot?.tacks ?? NO_TACKS)
  const sessions = useAgentActivity(s => s.snapshot?.sessions)
  const ready = useAgentActivity(s => s.ready)
  const expanded = useAgentActivity(s => s.expanded)
  const toggle = useAgentActivity(s => s.toggle)
  const setOpenTack = useAgentActivity(s => s.setOpenTack)
  const focus = useReviewFocus(s => s.focus)
  const selected = focus?.kind === 'tack' ? focus.id : null
  const summary = useProjectStore(s => s.summary)
  const list = useRef<HTMLDivElement>(null)
  const groups = useMemo(() => groupTacks(tacks, sessions ?? [], tackGroupKey), [tacks, sessions])
  const ordinals = useMemo(() => summary ? groupOrdinals(summary.compositions, summary.root_id) : undefined, [summary])

  // A chip, a mini timeline band or a locate focuses a tack; bring its row
  // into view. Per focus object, so selecting the same tack again finds a row
  // the list has since scrolled away from.
  useEffect(() => {
    if (focus?.kind !== 'tack') return
    const row = list.current?.querySelector<HTMLElement>(`[data-tack-id="${CSS.escape(focus.id)}"]`)
    row?.scrollIntoView?.({ block: 'nearest' })
  }, [focus])
  // A row unmounted under the pointer never hears it leave.
  useEffect(() => () => {
    if (useReviewFocus.getState().hover?.kind === 'tack') setReviewHover(null)
  }, [])

  const placeAt = (compositionId: string, tUs: number, endTUs: number | null): string | null => {
    const c = summary?.compositions[compositionId]
    if (!c) return null
    const time = formatTimecode(tUs, c.fps_num, c.fps_den) + (endTUs === null ? '' : ` – ${formatTimecode(endTUs, c.fps_num, c.fps_den)}`)
    return c.id === summary?.root_id ? time : `${groupDisplayName(c.id, c.label, ordinals, t)} · ${time}`
  }

  const place = (x: TackView): string => {
    if (x.composition_id === null || x.t_us === null) return t('tacks.state_unplaced')
    return placeAt(x.composition_id, x.t_us, x.end_t_us) ?? '—'
  }

  const row = (x: TackView) => {
    const open = expanded[tackRowKey(x.id)] ?? false
    const reason = tackUnplacedReason(x)
    const why = reason ? t(reason) : null
    const mark = tackMark(x)
    const move = tackMoveKey(x)
    const focusThis = () => setReviewFocus({ kind: 'tack', id: x.id })
    return <article key={x.id} data-tack-id={x.id} data-selected={selected === x.id ? 'true' : undefined}
      className={`agent-tack status-${x.status}${reason ? ' unplaced' : ''}`}
      onMouseEnter={() => setReviewHover({ kind: 'tack', id: x.id })} onMouseLeave={() => setReviewHover(null)}>
      <div className="agent-tack-row">
        <button type="button" className="agent-tack-main" aria-expanded={open}
          onClick={() => { if (open) { setOpenTack(null); if (selected === x.id) setReviewFocus(null) } else { setOpenTack(x.id); focusThis() } }}>
          <AppIcon icon={TACK_MARK_ICON[mark]} size="title" className={`agent-tack-kind kind-${mark}`} aria-label={t(`tacks.kind_${mark}`)} />
          {/* A closed tack's status leads its place line, leaving the label the row's width. */}
          <span className="agent-activity-copy"><span>{x.label}</span><small title={why ?? undefined}>
            {x.status !== 'open' && <><span className="agent-tack-status">{t(`tacks.status_${x.status}`)}</span> · </>}{place(x)}
            {move && <> · <span className="agent-tack-move">{t(move)}</span></>}</small></span>
          {/* The same fact, worded for who wrote it: on the user's own tack a
              change in its range is usually the agent's answer, not a warning. */}
          {x.outdated && x.status === 'open' && (x.author === 'user'
            ? <span className="agent-tack-outdated" title={t('tacks.changed_hint')}>{t('tacks.changed')}</span>
            : <span className="agent-tack-outdated" title={t('tacks.outdated_hint')}>{t('tacks.outdated')}</span>)}
        </button>
        {editor ? <button type="button" aria-label={t('tacks.locate')} title={why ?? t('tacks.locate')} disabled={reason !== null}
          onClick={() => { if (!open) setOpenTack(null); focusThis(); locate({ kind: 'tack', tack: x }) }}><AppIcon icon={SquareArrowOutUpRight} size="body" /></button>
          : <JumpButton item={{ kind: 'tack', tack: x }} why={why} onJump={() => { if (!open) setOpenTack(null); focusThis() }} />}
        {x.status === 'open' ? <>
          <button type="button" aria-label={t('tacks.resolve')} title={t('tacks.resolve_hint')}
            onClick={() => void setTackStatus([x.id], 'resolved')}><AppIcon icon={Check} size="body" /></button>
          <button type="button" aria-label={t('tacks.dismiss')} title={t('tacks.dismiss_hint')}
            onClick={() => void setTackStatus([x.id], 'dismissed')}><AppIcon icon={X} size="body" /></button>
        </> : <button type="button" aria-label={t('tacks.reopen')} title={t('tacks.reopen')}
          onClick={() => void setTackStatus([x.id], 'open')}><AppIcon icon={RotateCcw} size="body" /></button>}
      </div>
      {open && <div className="agent-activity-details agent-tack-details"
        onPointerDown={() => { if (selected !== x.id) focusThis() }}
        onFocus={() => { if (selected !== x.id) focusThis() }}>
        <TackConversation
          tack={x}
          leadingAction={
            <button type="button" className="agent-tack-convert" disabled={reason !== null} title={why ?? t('tacks.convert_hint')}
              onClick={() => void convertTackToMarker(x)}>{t('tacks.convert')}</button>
          }
        />
        {why && <p className="agent-tack-unplaced-note">{why}</p>}
      </div>}
    </article>
  }

  return <div className="agent-tacks" role="tabpanel" aria-label={t('agent_panel.tab_tacks')}
    onPointerDown={(e) => { if (selected !== null && !(e.target as Element).closest('[data-tack-id]')) releaseFocus() }}>
    {/* The count waiting on the user is the tab's badge; the subtitle, its
        title — the empty list's message already says what lands here. */}
    <div className="agent-activity-toolbar">
      <button type="button" className="agent-tack-new" data-testid="tack-new" title={t('tacks.new_hint')} onClick={openTackCompose}>
        <AppIcon icon={Plus} size="body" />{t('tacks.new')}</button>
    </div>
    <div className="agent-activity-list" ref={list}>
      {!groups.length && (ready
        ? <div className="agent-empty"><p>{t('tacks.empty')}</p><p className="agent-empty-subtitle">{t('tacks.retention')}</p></div>
        : <p className="agent-empty">{t('tacks.loading')}</p>)}
      {groups.map(g => {
        const pending = g.tacks.filter(x => x.status === 'open')
        const closed = g.tacks.filter(x => x.status !== 'open')
        const defaultOpen = tackGroupOpenByDefault(pending.length)
        const open = expanded[g.key] ?? defaultOpen
        const closedKey = tackClosedKey(g.id)
        const closedDefault = tackClosedOpenByDefault(pending.length)
        const closedOpen = expanded[closedKey] ?? closedDefault
        const title = g.user ? t('tacks.user_group') : g.session?.reason ?? t(g.id === null ? 'tacks.outside_session' : 'tacks.earlier_session')
        const client = g.user ? null : g.session?.client ?? g.tacks[0]?.client
        return <section key={g.key} className="agent-work-group agent-tack-group">
          <div className="agent-tack-group-heading">
            <button type="button" className="agent-work-heading" aria-expanded={open} onClick={() => toggle(g.key, defaultOpen)}>
              {open ? <AppIcon icon={ChevronDown} size="title" /> : <AppIcon icon={ChevronRight} size="title" />}
              <span><strong>{title}</strong><small>{[client, t('tacks.group_count', { open: pending.length, count: g.tacks.length })].filter(Boolean).join(' · ')}</small></span>
            </button>
            {pending.length > 0 && <button type="button" className="agent-tack-group-action" title={t('tacks.resolve_all_hint')}
              onClick={() => void setTackStatus(pending.map(x => x.id), 'resolved')}><AppIcon icon={CheckCheck} size="body" />{t('tacks.resolve_all')}</button>}
          </div>
          {open && pending.map(row)}
          {open && closed.length > 0 && <div className="agent-tack-closed">
            <div className="agent-tack-closed-heading">
              <button type="button" className="agent-tack-closed-toggle" aria-expanded={closedOpen} onClick={() => toggle(closedKey, closedDefault)}>
                {t('tacks.closed_section', { count: closed.length })}
                {closedOpen ? <AppIcon icon={ChevronDown} size="label" /> : <AppIcon icon={ChevronRight} size="label" />}</button>
              <button type="button" className="agent-tack-closed-clear" title={t('tacks.clear_closed_hint')}
                onClick={() => void deleteTacks({ tack_ids: closed.map(x => x.id) })}>{t('tacks.clear_closed')}</button>
            </div>
            {closedOpen && closed.map(row)}
          </div>}
        </section>
      })}
      {groups.length > 0 && <p className="agent-retention-note agent-list-footnote">{t('tacks.retention')}</p>}
    </div>
  </div>
}
