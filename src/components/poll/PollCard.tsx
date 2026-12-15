'use client'

// 투표 카드: 게시글 본문, 에디터 안, 만들기 창 미리보기, 신고 심사 창에서 모두 같은 부품을 씀
// - 폭에 따른 배치는 화면 크기가 아니라 카드 폭(@container) 기준 → 휴대폰 미리보기가 실제와 같음

import { useMemo, useState, type CSSProperties } from 'react'
import { useRouter } from 'next/navigation'
import { BarChart3, Check, Clock, EyeOff, Loader2, Trophy, Users } from 'lucide-react'
import CustomPopup from '@/components/CustomPopup'
import { parseCssColor, relativeLuminance } from '@/lib/colorUtils'
import { extractPlainText } from '@/lib/htmlText'
import { sanitizeHtml } from '@/lib/sanitizeHtml'
import {
  castPollVote,
  closePoll,
  formatPollTime,
  setPollDeadline,
  type PollAnswers,
  type PollQuestion,
  type PollResult,
  type PollStyle,
  type PollView,
} from '@/lib/polls'
import PollPhotos from './PollPhotos'
import { PollDeadlinePopup, PollVotersPopup } from './PollPopups'
import { exportPollCsv, openInBrowser, openPollClone, PollSharePopup } from './PollTools'
import { canSharePollResult } from '@/lib/pollShare'

interface PollCardProps {
  poll: PollView
  /** view: 실제 투표 / preview: 만드는 중 (눌러 볼 수 있지만 저장 안 됨) / readonly: 보기만 */
  mode?: 'view' | 'preview' | 'readonly'
  isLoggedIn?: boolean
  /** 저장된 뒤 새 결과 */
  onChange?: (poll: PollView) => void
  /** 마감 등으로 서버와 화면이 달라졌을 때 다시 불러오기 */
  onRefresh?: () => void
  /** true 를 돌려주면 동작을 막음 (사이트 얼리기) */
  checkBlocked?: () => Promise<boolean>
}

interface PopupState {
  title: string
  message: string
  confirm?: { text: string; danger?: boolean; run: () => void }
}

const RADIUS: Record<PollStyle['radius'], string> = { none: '0px', small: '10px', large: '22px' }
const WIDTH_CLASS: Record<PollStyle['width'], string> = { full: 'w-full', wide: 'w-full @lg:w-4/5', narrow: 'w-full @lg:w-3/5' }
const DEFAULT_BAR = { normal: '#2563eb', event: '#d97706' }

/** 배경색만 정하고 글자색을 안 정했을 때 읽기 쉬운 글자색 */
const readableOn = (color: string): string | undefined => {
  const c = parseCssColor(color)
  if (!c || c.a < 0.5) return undefined
  return relativeLuminance(c) > 0.4 ? '#18181b' : '#fafafa'
}

export const RichLabel = ({ html, className = '' }: { html: string; className?: string }) => {
  const clean = useMemo(() => sanitizeHtml(html), [html])
  return <span className={`min-w-0 break-words ${className}`} dangerouslySetInnerHTML={{ __html: clean }} />
}

const sameAnswers = (a: PollAnswers, b: PollAnswers) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  return [...keys].every((k) => [...(a[k] ?? [])].sort().join() === [...(b[k] ?? [])].sort().join())
}

export default function PollCard({ poll, mode = 'view', isLoggedIn = false, onChange, onRefresh, checkBlocked }: PollCardProps) {
  const { style } = poll
  const isEvent = poll.kind === 'event'
  const savedAnswers = poll.mine?.answers ?? {}
  const hasVoted = Object.keys(savedAnswers).length > 0

  // 아직 저장하지 않은 선택. null 이면 저장된 선택을 그대로 보여 줌
  const [pending, setPending] = useState<PollAnswers | null>(null)
  const [busy, setBusy] = useState<'vote' | 'cancel' | 'close' | 'deadline' | null>(null)
  // 연결 문제로 실패한 요청 (고른 내용은 그대로 두고 [다시 시도] 표시)
  const [retry, setRetry] = useState<{ message: string; run: () => void } | null>(null)
  const [popup, setPopup] = useState<PopupState | null>(null)
  const [showVoters, setShowVoters] = useState(false)
  const [showDeadline, setShowDeadline] = useState(false)
  const [deadlineError, setDeadlineError] = useState<string | null>(null)
  const [showShare, setShowShare] = useState(false)
  const [exporting, setExporting] = useState(false)
  const router = useRouter()

  const canPick = mode !== 'readonly' && !poll.closed && !poll.browser_used && (!hasVoted || poll.allow_change) && !busy
  // 마감되면 저장하지 않은 선택은 버리고 저장된 선택만 표시
  const answers = poll.closed ? savedAnswers : pending ?? savedAnswers
  const answeredCount = poll.questions.filter((q) => (answers[q.id] ?? []).length > 0).length
  const isComplete = answeredCount === poll.questions.length
  const isChanged = !sameAnswers(answers, savedAnswers)

  const pick = (q: PollQuestion, optionId: string) => {
    if (!canPick) return
    const current = answers[q.id] ?? []
    const next = !poll.multiple ? [optionId] : current.includes(optionId) ? current.filter((id) => id !== optionId) : [...current, optionId]
    setRetry(null)
    setPending({ ...answers, [q.id]: next })
  }

  const run = async (kind: 'vote' | 'cancel' | 'close', request: () => Promise<PollResult<PollView>>) => {
    setPopup(null)
    setRetry(null)
    setBusy(kind)
    if (checkBlocked && (await checkBlocked())) {
      setBusy(null)
      return
    }
    const result = await request()
    setBusy(null)
    if (result.ok) {
      if (kind !== 'close') setPending(null)
      onChange?.(result.data)
      return
    }
    if (result.error.code === 'NETWORK') {
      setRetry({ message: result.error.message, run: () => void run(kind, request) })
      return
    }
    setPopup({ title: '처리하지 못했습니다', message: result.error.message })
    onRefresh?.()
  }

  const submit = () => {
    if (mode !== 'view' || !isComplete || busy) return
    if (!isLoggedIn && !poll.allow_guest) {
      setPopup({ title: '로그인 필요', message: '로그인한 회원만 참여할 수 있는 투표입니다.' })
      return
    }
    const send = () => void run('vote', () => castPollVote(poll.id, answers))
    if (!poll.allow_change) {
      setPopup({
        title: '투표 확인',
        message: '이 투표는 참여한 뒤 선택을 바꾸거나 취소할 수 없습니다.\n이대로 투표할까요?',
        confirm: { text: '투표하기', run: send },
      })
      return
    }
    send()
  }

  const askCancel = () =>
    setPopup({
      title: '투표 취소',
      message: '내 투표를 취소할까요? 마감 전에는 다시 투표할 수 있고, 다시 투표하면 (편집됨)으로 표시됩니다.',
      confirm: { text: '투표 취소', danger: true, run: () => void run('cancel', () => castPollVote(poll.id, {})) },
    })

  const askClose = () =>
    setPopup({
      title: '지금 마감',
      message: `투표를 지금 마감할까요?${poll.hide_results ? ' 숨겨 둔 결과가 모두에게 공개됩니다.' : ''}\n마감하면 다시 열 수 없습니다.`,
      confirm: { text: '마감하기', danger: true, run: () => void run('close', () => closePoll(poll.id)) },
    })

  const clone = () => {
    const problem = openPollClone(poll, (path) => router.push(path))
    if (problem) setPopup({ title: '복제하지 못했습니다', message: problem })
  }

  const exportCsv = async () => {
    if (exporting) return
    setExporting(true)
    const result = await exportPollCsv(poll.id)
    setExporting(false)
    if (result.ok) return
    setPopup({
      title: '엑셀 저장',
      message: result.message,
      ...(result.needBrowser && { confirm: { text: '브라우저로 열기', run: () => { setPopup(null); openInBrowser() } } }),
    })
  }

  const saveDeadline = async (iso: string | null) => {
    setBusy('deadline')
    setDeadlineError(null)
    const result = await setPollDeadline(poll.id, iso)
    setBusy(null)
    if (!result.ok) {
      setDeadlineError(result.error.message)
      return
    }
    setShowDeadline(false)
    onChange?.(result.data)
  }

  const bar = style.bar ?? DEFAULT_BAR[poll.kind]
  const cardStyle: CSSProperties = {
    backgroundColor: style.bg ?? undefined,
    color: style.text ?? (style.bg ? readableOn(style.bg) : undefined),
    borderColor: style.border ?? undefined,
    borderWidth: style.borderWidth,
    borderRadius: RADIUS[style.radius],
  }
  const participants = poll.members + poll.guests
  const badgeClass = 'inline-flex items-center gap-1 px-2 py-0.5 border border-current/30 font-bold'
  const toolClass = 'min-h-10 px-3 py-2 text-xs font-bold border border-current/40 hover:bg-current/10 disabled:opacity-50'

  return (
    <div className="@container my-4 text-sm leading-normal">
      <div
        data-poll-card={poll.id}
        className={`${WIDTH_CLASS[style.width]} mx-auto p-3.5 @lg:p-5 space-y-4 border-solid border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100`}
        style={cardStyle}
      >
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 font-black text-white" style={{ backgroundColor: DEFAULT_BAR[poll.kind] }}>
            {isEvent ? <Trophy className="w-3 h-3" /> : <BarChart3 className="w-3 h-3" />}
            {isEvent ? '이벤트' : '투표'}
          </span>
          {poll.multiple && <span className={badgeClass}>복수 선택</span>}
          {poll.anonymous && <span className={badgeClass}>익명</span>}
          {!poll.allow_guest && <span className={badgeClass}>회원만</span>}
          <span className={badgeClass}>
            <Clock className="w-3 h-3" />
            {poll.closed ? '마감됨' : poll.closes_at ? `${formatPollTime(poll.closes_at)} 마감` : '진행 중'}
          </span>
        </div>

        {isEvent && !poll.closed && (
          <div className="space-y-1">
            <p className="!mb-1 !text-xs !min-h-0 font-bold">
              {answeredCount}/{poll.questions.length} 문항 응답
            </p>
            <div className="h-1.5 bg-current/15">
              <div className="h-full transition-[width]" style={{ width: `${(answeredCount / poll.questions.length) * 100}%`, backgroundColor: bar }} />
            </div>
          </div>
        )}

        {poll.questions.map((q, i) => (
          <PollQuestionView
            key={q.id}
            poll={poll}
            question={q}
            number={isEvent ? i + 1 : null}
            picked={answers[q.id] ?? []}
            canPick={canPick}
            bar={bar}
            participants={participants}
            onPick={(optionId) => pick(q, optionId)}
          />
        ))}

        <div className="text-xs opacity-80 [&_p]:!mb-1 [&_p]:!text-xs [&_p]:!min-h-0 [&_p:last-child]:!mb-0">
          <p className="flex flex-wrap items-center gap-x-2 font-bold">
            <span className="inline-flex items-center gap-1">
              <Users className="w-3.5 h-3.5" />
              {participants.toLocaleString('ko-KR')}명 참여
            </span>
            {poll.guests > 0 && (
              <span>
                회원 {poll.members.toLocaleString('ko-KR')} · 비로그인 {poll.guests.toLocaleString('ko-KR')}
              </span>
            )}
            {poll.edited > 0 && <span>(편집됨) {poll.edited}명</span>}
          </p>
          {poll.hide_results && !poll.closed && (
            <p className="flex items-start gap-1">
              <EyeOff className="w-3.5 h-3.5 shrink-0 mt-px" />
              <span>결과는 마감 후 공개됩니다. 글쓴이와 제작자·최고관리자는 중간 결과를 볼 수 있습니다.</span>
            </p>
          )}
          {poll.anonymous && <p>익명 투표입니다. 누가 무엇을 골랐는지는 관리자에게도 보이지 않습니다.</p>}
          {!poll.allow_change && !poll.closed && <p>참여한 뒤에는 선택을 바꿀 수 없습니다.</p>}
          {poll.browser_used && !poll.closed && <p>이 브라우저에서 이미 회원으로 투표했습니다. 로그인하면 내 선택을 볼 수 있습니다.</p>}
          {hasVoted && (
            <p className="font-bold">
              참여했습니다{poll.mine?.edited ? ' (편집됨)' : ''}
              {isChanged && !poll.closed ? ' · 바꾼 선택이 아직 저장되지 않았습니다' : ''}
            </p>
          )}
        </div>

        {retry && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-2 p-2.5 border border-red-500 text-xs font-semibold">
            <span>{retry.message}</span>
            <button type="button" onClick={retry.run} className={toolClass}>
              다시 시도
            </button>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {mode !== 'readonly' && !poll.closed && !poll.browser_used && (!hasVoted || (poll.allow_change && isChanged)) && (
            <button
              type="button"
              onClick={submit}
              disabled={!isComplete || busy !== null}
              className="min-h-11 px-6 py-2.5 text-sm font-black text-white disabled:opacity-45 inline-flex items-center justify-center gap-2 w-full @sm:w-auto"
              style={{ backgroundColor: bar, color: readableOn(bar) }}
            >
              {busy === 'vote' && <Loader2 className="w-4 h-4 animate-spin" />}
              {busy === 'vote' ? '저장 중...' : hasVoted ? '바꾼 선택 저장' : isEvent ? '참여하기' : '투표하기'}
            </button>
          )}
          {mode === 'view' && hasVoted && isChanged && !poll.closed && (
            <button type="button" onClick={() => setPending(null)} disabled={busy !== null} className={toolClass}>
              되돌리기
            </button>
          )}
          {mode === 'view' && hasVoted && !isChanged && poll.allow_change && !poll.closed && (
            <button type="button" onClick={askCancel} disabled={busy !== null} className={toolClass}>
              {busy === 'cancel' ? '취소 중...' : '투표 취소'}
            </button>
          )}
          {poll.can_see_voters && (
            <button type="button" onClick={() => setShowVoters(true)} className={toolClass}>
              투표 내역
            </button>
          )}
          {mode === 'view' && canSharePollResult(poll) && (
            <button type="button" onClick={() => setShowShare(true)} className={toolClass}>
              결과 공유
            </button>
          )}
          {mode === 'view' && poll.can_clone && (
            <button type="button" onClick={clone} disabled={busy !== null} className={toolClass}>
              복제
            </button>
          )}
          {mode === 'view' && poll.can_export && (
            <button type="button" onClick={() => void exportCsv()} disabled={exporting} className={toolClass}>
              {exporting ? '만드는 중...' : '엑셀 저장'}
            </button>
          )}
          {mode === 'view' && poll.can_manage && !poll.closed && (
            <>
              <button
                type="button"
                onClick={() => {
                  setDeadlineError(null)
                  setShowDeadline(true)
                }}
                disabled={busy !== null}
                className={toolClass}
              >
                마감 시간 변경
              </button>
              <button type="button" onClick={askClose} disabled={busy !== null} className={toolClass}>
                {busy === 'close' ? '마감 중...' : '지금 마감'}
              </button>
            </>
          )}
        </div>
      </div>

      {showVoters && <PollVotersPopup poll={poll} onClose={() => setShowVoters(false)} />}
      {showShare && (
        <PollSharePopup
          poll={poll}
          title={null}
          isLoggedIn={isLoggedIn}
          navigate={(path) => router.push(path)}
          onClose={() => setShowShare(false)}
        />
      )}
      {showDeadline && (
        <PollDeadlinePopup
          current={poll.closes_at}
          saving={busy === 'deadline'}
          error={deadlineError}
          onSave={(iso) => void saveDeadline(iso)}
          onClose={() => setShowDeadline(false)}
        />
      )}
      <CustomPopup
        isOpen={popup !== null}
        type={popup?.confirm ? 'confirm' : 'alert'}
        title={popup?.title ?? ''}
        message={popup?.message ?? ''}
        confirmText={popup?.confirm?.text ?? '확인'}
        cancelText="돌아가기"
        isDanger={popup?.confirm?.danger}
        onConfirm={() => (popup?.confirm ? popup.confirm.run() : setPopup(null))}
        onCancel={() => setPopup(null)}
      />
    </div>
  )
}

// ---------------------------------------------------------------------
// 문항 하나
// ---------------------------------------------------------------------
function PollQuestionView({ poll, question, number, picked, canPick, bar, participants, onPick }: {
  poll: PollView
  question: PollQuestion
  number: number | null
  picked: string[]
  canPick: boolean
  bar: string
  participants: number
  onPick: (optionId: string) => void
}) {
  const { layout, photo, radius } = poll.style
  const hasPhotos = question.options.some((o) => o.images.length > 0)
  // 사진이 있으면 좁은 폭(휴대폰)에서는 한 줄에 하나씩 → 사진이 작아지지 않게
  const listClass =
    layout === 'grid'
      ? `grid gap-2.5 ${hasPhotos ? 'grid-cols-1 @xl:grid-cols-2' : 'grid-cols-2'}`
      : layout === 'row'
        ? `flex gap-2.5 ${hasPhotos ? 'flex-col @xl:flex-row @xl:flex-wrap' : 'flex-wrap'}`
        : 'grid grid-cols-1 gap-2.5'
  const itemClass = layout === 'row' ? (hasPhotos ? '@xl:flex-1 @xl:min-w-[220px]' : 'flex-1 min-w-[130px]') : ''

  return (
    <section className="space-y-2.5" aria-label={number ? `문항 ${number}` : undefined}>
      <div className="flex items-start justify-between gap-2">
        <p className="!mb-0 !text-base font-bold min-w-0 flex gap-1.5">
          {number && <span className="shrink-0">{number}.</span>}
          <RichLabel html={question.html} />
        </p>
        {number && !poll.closed && (
          <span className={`shrink-0 mt-0.5 px-2 py-0.5 text-[11px] font-bold border border-current/30 ${picked.length > 0 ? '' : 'opacity-60'}`}>
            {picked.length > 0 ? '응답함' : '미응답'}
          </span>
        )}
      </div>
      {poll.multiple && !poll.closed && <p className="!mb-2.5 !text-xs opacity-80 font-semibold">여러 개 고를 수 있습니다 · {picked.length}개 선택됨</p>}

      <div className={listClass} role={poll.multiple ? 'group' : 'radiogroup'} aria-label={extractPlainText(question.html)}>
        {question.options.map((o, i) => {
          const isPicked = picked.includes(o.id)
          const count = poll.counts?.[o.id]
          const votes = (count?.m ?? 0) + (count?.g ?? 0)
          const percent = participants > 0 ? Math.round((votes / participants) * 100) : 0
          const name = extractPlainText(o.html) || `${i + 1}번 ${o.images.length > 0 ? '사진' : '선택지'}`
          return (
            <div
              key={o.id}
              className={`min-w-0 overflow-hidden border-2 border-solid bg-current/5 flex flex-col ${isPicked ? '' : 'border-current/15'} ${itemClass}`}
              style={{ borderColor: isPicked ? bar : undefined, borderRadius: RADIUS[radius] }}
            >
              {o.images.length > 0 && (
                <div className="pt-2.5 px-2.5">
                  <PollPhotos images={o.images} captions={o.captions} size={photo} label={name} />
                </div>
              )}
              <button
                type="button"
                role={poll.multiple ? 'checkbox' : 'radio'}
                aria-checked={isPicked}
                aria-label={name}
                onClick={() => onPick(o.id)}
                aria-disabled={!canPick}
                className={`w-full min-h-12 flex-1 px-3 py-2.5 flex items-center gap-2.5 text-left ${canPick ? 'cursor-pointer hover:bg-current/5' : 'cursor-default'}`}
              >
                <span
                  className={`w-5 h-5 shrink-0 flex items-center justify-center border-2 border-solid ${poll.multiple ? '' : 'rounded-full'} ${isPicked ? '' : 'border-current/50'}`}
                  style={isPicked ? { borderColor: bar, backgroundColor: bar, color: readableOn(bar) } : undefined}
                >
                  {isPicked && <Check className="w-3.5 h-3.5" strokeWidth={3.5} />}
                </span>
                <RichLabel html={o.html || name} className="flex-1 font-semibold" />
                {poll.counts && (
                  <span className="shrink-0 text-right text-xs leading-tight">
                    <b>{votes.toLocaleString('ko-KR')}표</b> <span className="opacity-75">{percent}%</span>
                  </span>
                )}
              </button>
              {poll.counts && (
                <div className="px-3 pb-2.5 space-y-1">
                  <div className="h-2 bg-current/10 overflow-hidden" style={{ borderRadius: RADIUS[radius] }}>
                    <div className="h-full transition-[width]" style={{ width: `${percent}%`, backgroundColor: bar }} />
                  </div>
                  {((count?.g ?? 0) > 0 || (count?.e ?? 0) > 0) && (
                    <p className="!mb-0 !text-[11px] !min-h-0 leading-snug opacity-75">
                      {[
                        (count?.g ?? 0) > 0 ? `회원 ${count?.m}표 · 비로그인 ${count?.g}표` : '',
                        (count?.e ?? 0) > 0 ? `(편집됨) ${count?.e}명` : '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}
