'use client'

// 투표 카드에서 여는 창: 투표 내역(누가 무엇을 골랐는지), 마감 시간 변경

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Loader2, X } from 'lucide-react'
import { extractPlainText } from '@/lib/htmlText'
import { openUserProfile } from '@/lib/userProfile'
import {
  fetchPollVoters,
  formatPollTime,
  isoToLocalInput,
  localInputToIso,
  type PollOption,
  type PollView,
  type PollVoters,
} from '@/lib/polls'

export function PollDialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const backdropDownRef = useRef(false)

  // Esc 로 이 창만 닫기 (아래쪽 게시글 창까지 닫히지 않도록 전파 차단)
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', handleKey, true)
    return () => window.removeEventListener('keydown', handleKey, true)
  }, [onClose])

  return createPortal(
    <div
      className="fixed inset-0 z-[11000] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
      onMouseDown={(e) => {
        backdropDownRef.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        e.stopPropagation()
        if (e.target === e.currentTarget && backdropDownRef.current) onClose()
        backdropDownRef.current = false
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="w-full max-w-md max-h-[85vh] overflow-y-auto overscroll-contain bg-white dark:bg-zinc-950 border-2 border-zinc-900 dark:border-white rounded-none shadow-2xl text-zinc-900 dark:text-white"
      >
        <div className="sticky top-0 z-10 flex items-center justify-between gap-2 px-5 pt-4 pb-2 bg-white dark:bg-zinc-950 border-b border-zinc-900 dark:border-white">
          <h3 className="text-sm font-black">{title}</h3>
          <button type="button" onClick={onClose} aria-label="닫기" className="p-1.5 -mr-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-5 py-4">{children}</div>
      </div>
    </div>,
    document.body
  )
}

// ---------------------------------------------------------------------
// 투표 내역
// ---------------------------------------------------------------------
export function PollVotersPopup({ poll, onClose }: { poll: PollView; onClose: () => void }) {
  return (
    <PollDialog title="투표 내역" onClose={onClose}>
      <div className="space-y-5">
        {poll.questions.map((q, qi) => (
          <section key={q.id} className="space-y-2">
            <h4 className="text-sm font-bold break-words">
              {poll.kind === 'event' && `${qi + 1}. `}
              {extractPlainText(q.html)}
            </h4>
            {q.options.map((o, oi) => (
              <VoterList key={o.id} pollId={poll.id} option={o} index={oi} />
            ))}
          </section>
        ))}
      </div>
    </PollDialog>
  )
}

function VoterList({ pollId, option, index }: { pollId: string; option: PollOption; index: number }) {
  const [data, setData] = useState<PollVoters | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [isOpen, setIsOpen] = useState(false)

  const loadMore = async () => {
    setLoading(true)
    setError(null)
    const result = await fetchPollVoters(pollId, option.id, data?.users.length ?? 0)
    setLoading(false)
    if (!result.ok) {
      setError(result.error.message)
      return
    }
    // 불러오는 사이 순서가 바뀌어 같은 사람이 두 번 오더라도 한 번만 표시
    setData((prev) => {
      const known = new Set(prev?.users.map((u) => u.user_id))
      return { ...result.data, users: [...(prev?.users ?? []), ...result.data.users.filter((u) => !known.has(u.user_id))] }
    })
  }

  const toggle = () => {
    if (!isOpen && !data && !loading) void loadMore()
    setIsOpen(!isOpen)
  }

  const name = extractPlainText(option.html) || `${index + 1}번 사진`
  const isEmpty = data && data.total + data.withdrawn + data.guests === 0

  return (
    <div className="border border-zinc-300 dark:border-zinc-700">
      <button type="button" onClick={toggle} aria-expanded={isOpen} className="w-full min-h-11 px-3 py-2 flex items-center justify-between gap-2 text-left text-xs font-bold hover:bg-zinc-100 dark:hover:bg-zinc-900">
        <span className="min-w-0 break-words">{name}</span>
        <span className="shrink-0 text-zinc-500 dark:text-zinc-400">{isOpen ? '접기' : '펼치기'}</span>
      </button>
      {isOpen && (
        <div className="px-3 pb-3 space-y-2 text-xs">
          {isEmpty && <p className="text-zinc-500 dark:text-zinc-400">아직 투표한 사람이 없습니다.</p>}
          {data && data.users.length > 0 && (
            <ul className="flex flex-wrap gap-1.5">
              {data.users.map((u) => (
                <li key={u.user_id}>
                  <button type="button" onClick={() => openUserProfile(u.user_id)} className="px-2 py-1.5 bg-zinc-100 dark:bg-zinc-800 hover:underline font-semibold">
                    {u.nickname || '익명사용자'}
                    {u.edited && <span className="ml-1 font-normal text-zinc-500 dark:text-zinc-400">(편집됨)</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {data && data.withdrawn > 0 && <p className="text-zinc-500 dark:text-zinc-400">탈퇴한 회원 {data.withdrawn}명</p>}
          {data && data.guests > 0 && <p className="text-zinc-500 dark:text-zinc-400">비로그인 참여자 {data.guests}명</p>}
          {error && <p className="font-semibold text-red-600 dark:text-red-400">{error}</p>}
          {loading && <Loader2 className="w-4 h-4 animate-spin" />}
          {!loading && (error || (data && data.users.length < data.total)) && (
            <button type="button" onClick={() => void loadMore()} className="px-3 py-1.5 border border-zinc-400 dark:border-zinc-600 font-bold">
              {error ? '다시 시도' : '더 보기'}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------
// 마감 시간 입력 (만들기 창과 같이 씀)
// ---------------------------------------------------------------------
// 이미 정한 마감이 있으면 그 시각부터, 없으면 지금부터 더함
const addDays = (value: string | null, days: number): string => {
  const from = Math.max(Date.now(), value ? new Date(value).getTime() : 0)
  return new Date(from + days * 24 * 60 * 60 * 1000).toISOString()
}

export function DeadlineInput({ value, onChange, disabled }: { value: string | null; onChange: (iso: string | null) => void; disabled?: boolean }) {
  const buttonClass = 'px-3 py-2 text-xs font-bold border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50'

  return (
    <div className="space-y-2">
      <input
        type="datetime-local"
        aria-label="마감 시간"
        value={isoToLocalInput(value)}
        onChange={(e) => onChange(localInputToIso(e.target.value))}
        disabled={disabled}
        className="w-full min-h-11 px-3 py-2 text-sm bg-white dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-700 rounded-none text-zinc-900 dark:text-white dark:[color-scheme:dark] disabled:opacity-50"
      />
      <div className="flex flex-wrap gap-1.5">
        {[1, 3, 7].map((days) => (
          <button key={days} type="button" disabled={disabled} onClick={() => onChange(addDays(value, days))} className={buttonClass}>
            +{days}일
          </button>
        ))}
        <button type="button" disabled={disabled || !value} onClick={() => onChange(null)} className={buttonClass}>
          마감 시간 없음
        </button>
      </div>
    </div>
  )
}

export function PollDeadlinePopup({ current, saving, error, onSave, onClose }: {
  current: string | null
  saving: boolean
  error: string | null
  onSave: (iso: string | null) => void
  onClose: () => void
}) {
  const [value, setValue] = useState(current)
  return (
    <PollDialog title="마감 시간 변경" onClose={onClose}>
      <div className="space-y-4 text-xs">
        <p className="text-zinc-600 dark:text-zinc-300">지금 마감 시간: {current ? formatPollTime(current) : '없음'}</p>
        <DeadlineInput value={value} onChange={setValue} disabled={saving} />
        {error && <p className="font-semibold text-red-600 dark:text-red-400">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={saving} className="px-4 py-2 font-bold border border-zinc-400 dark:border-zinc-700">
            취소
          </button>
          <button
            type="button"
            onClick={() => onSave(value)}
            disabled={saving || value === current}
            className="px-5 py-2 font-black bg-zinc-900 text-white dark:bg-white dark:text-black disabled:opacity-50"
          >
            {saving ? '저장 중...' : '저장'}
          </button>
        </div>
      </div>
    </PollDialog>
  )
}
