'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { BarChart3, Calendar, Clock, Loader2, Search, Trophy, Users } from 'lucide-react'
import CustomPopup from '../CustomPopup'
import { PollDeadlinePopup } from '../poll/PollPopups'
import { exportPollCsv, openInBrowser, openPollClone } from '../poll/PollTools'
import { extractPlainText } from '@/lib/htmlText'
import { getPostPath } from '@/lib/postRoute'
import {
  closePoll,
  fetchPollList,
  fetchPostPolls,
  formatPollTime,
  POLL_LIST_PAGE,
  setPollDeadline,
  type PollListItem,
  type PollListScope,
  type PollListStatus,
} from '@/lib/polls'

interface PollManageViewProps {
  /** 주소로 이동 (허브 닫기 + 페이지 이동은 부모가 처리) */
  onNavigate: (path: string) => void
}

interface PopupState {
  title: string
  message: string
  confirm?: { text: string; danger?: boolean; run: () => void }
}

const SEARCH_DELAY_MS = 400

const segmentClass = (selected: boolean) =>
  `min-w-0 px-1 py-2 rounded-lg text-[11px] font-bold leading-tight transition ${
    selected ? 'bg-emerald-600 text-white shadow-sm' : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200'
  }`
const actionClass =
  'min-h-9 px-2.5 py-1.5 rounded-lg text-[11px] font-bold border border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition disabled:opacity-50'

const postPathOf = (item: PollListItem) => getPostPath({ id: item.post_id, post_no: item.post_no, feed_type: item.feed_type })
const feedOf = (item: PollListItem): 'community' | 'clan' => (item.feed_type === 'community' ? 'community' : 'clan')

/** 마이 프로필 > 투표 관리 (진행 중 / 마감됨, 검색. 회원은 자기 투표만, 제작자·최고관리자는 전체도) */
export default function PollManageView({ onNavigate }: PollManageViewProps) {
  const [status, setStatus] = useState<PollListStatus>('open')
  const [scope, setScope] = useState<PollListScope>('mine')
  const [input, setInput] = useState('')
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<PollListItem[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [canAll, setCanAll] = useState(false)
  const [loading, setLoading] = useState<'first' | 'more' | null>('first')
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [popup, setPopup] = useState<PopupState | null>(null)
  const [deadline, setDeadline] = useState<{ item: PollListItem; saving: boolean; error: string | null } | null>(null)
  const requestRef = useRef(0)

  // 검색어는 입력을 멈춘 뒤에 반영
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(input.trim()), SEARCH_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [input])

  const load = useCallback(
    async (offset: number) => {
      const id = ++requestRef.current
      setLoading(offset === 0 ? 'first' : 'more')
      setError(null)
      const result = await fetchPollList(status, scope, query, offset)
      if (id !== requestRef.current) return
      setLoading(null)
      if (!result.ok) {
        setError(result.error.code === 'MISSING' ? '투표 관리 기능이 아직 준비되지 않았습니다.' : result.error.message)
        if (offset === 0) setItems([])
        return
      }
      setItems((prev) => (offset === 0 ? result.data.items : [...prev, ...result.data.items.filter((n) => !prev.some((p) => p.id === n.id))]))
      setHasMore(result.data.hasMore)
      setCanAll(result.data.canAll)
    },
    [status, scope, query]
  )

  useEffect(() => {
    const timer = window.setTimeout(() => void load(0), 0)
    return () => {
      window.clearTimeout(timer)
      requestRef.current += 1
    }
  }, [load])

  const reload = () => void load(0)

  const askClose = (item: PollListItem) =>
    setPopup({
      title: '지금 마감',
      message: `투표를 지금 마감할까요?${item.hide_results ? ' 숨겨 둔 결과가 모두에게 공개됩니다.' : ''}\n마감하면 다시 열 수 없습니다.`,
      confirm: {
        text: '마감하기',
        danger: true,
        run: async () => {
          setPopup(null)
          setBusyId(item.id)
          const result = await closePoll(item.id)
          setBusyId(null)
          if (!result.ok) setPopup({ title: '처리하지 못했습니다', message: result.error.message })
          reload()
        },
      },
    })

  const saveDeadline = async (iso: string | null) => {
    if (!deadline) return
    setDeadline({ ...deadline, saving: true, error: null })
    const result = await setPollDeadline(deadline.item.id, iso)
    if (!result.ok) {
      setDeadline({ ...deadline, saving: false, error: result.error.message })
      return
    }
    setDeadline(null)
    reload()
  }

  const clone = async (item: PollListItem) => {
    setBusyId(item.id)
    const result = await fetchPostPolls(item.post_id)
    setBusyId(null)
    const poll = result.ok ? result.data.find((p) => p.id === item.id) : null
    if (!poll) {
      setPopup({ title: '복제하지 못했습니다', message: result.ok ? '투표를 찾을 수 없습니다.' : result.error.message })
      return
    }
    const problem = openPollClone(poll, onNavigate, feedOf(item))
    if (problem) setPopup({ title: '복제하지 못했습니다', message: problem })
  }

  const exportCsv = async (item: PollListItem) => {
    setBusyId(item.id)
    const result = await exportPollCsv(item.id)
    setBusyId(null)
    if (result.ok) return
    const postUrl = `${window.location.origin}${postPathOf(item)}`
    setPopup({
      title: '엑셀 저장',
      message: result.message,
      ...(result.needBrowser && { confirm: { text: '브라우저로 열기', run: () => { setPopup(null); openInBrowser(postUrl) } } }),
    })
  }

  return (
    <div className="p-5 space-y-3">
      <div role="tablist" className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-zinc-200/70 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
        {(
          [
            ['open', '진행 중'],
            ['closed', '마감됨'],
          ] as const
        ).map(([value, label]) => (
          <button key={value} type="button" role="tab" aria-selected={status === value} onClick={() => setStatus(value)} className={segmentClass(status === value)}>
            {label}
          </button>
        ))}
      </div>

      {canAll && (
        <div role="radiogroup" aria-label="보기 범위" className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-zinc-200/70 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
          {(
            [
              ['all', '전체'],
              ['mine', '내가 만든 투표'],
            ] as const
          ).map(([value, label]) => (
            <button key={value} type="button" role="radio" aria-checked={scope === value} onClick={() => setScope(value)} className={segmentClass(scope === value)}>
              {label}
            </button>
          ))}
        </div>
      )}

      <label className="flex items-center gap-2 px-3 rounded-xl bg-zinc-50 dark:bg-zinc-800/50 border border-zinc-200/80 dark:border-zinc-800 focus-within:border-emerald-500">
        <Search className="w-4 h-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
        <input
          type="search"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          maxLength={50}
          placeholder="글 제목이나 질문으로 찾기"
          aria-label="투표 찾기"
          className="w-full min-w-0 py-2.5 bg-transparent text-xs text-zinc-900 dark:text-white placeholder-zinc-500 focus:outline-none"
        />
      </label>

      {loading === 'first' ? (
        <div className="py-12 flex flex-col items-center justify-center gap-2 text-zinc-500 dark:text-zinc-400">
          <Loader2 className="w-6 h-6 animate-spin text-emerald-500" />
          <span className="text-xs">투표 목록을 불러오는 중...</span>
        </div>
      ) : error && items.length === 0 ? (
        <div className="py-10 text-center text-xs text-zinc-500 dark:text-zinc-400 space-y-3">
          <p className="font-semibold">{error}</p>
          <button type="button" onClick={reload} className={actionClass}>
            다시 시도
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="py-12 text-center text-xs font-semibold text-zinc-500 dark:text-zinc-400">
          {query ? '찾는 투표가 없습니다.' : status === 'open' ? '진행 중인 투표가 없습니다.' : '마감된 투표가 없습니다.'}
        </div>
      ) : (
        <div className="max-h-[50vh] overflow-y-auto overscroll-contain space-y-2 pr-1">
          {items.map((item) => {
            const isEvent = item.kind === 'event'
            const question = extractPlainText(item.question_html)
            const busy = busyId === item.id
            const isOpen = status === 'open'
            return (
              <div key={item.id} className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-800/50 border border-zinc-200/80 dark:border-zinc-800 space-y-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span
                    className={`inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded shrink-0 text-white ${isEvent ? 'bg-amber-600' : 'bg-blue-600'}`}
                  >
                    {isEvent ? <Trophy className="w-3 h-3" /> : <BarChart3 className="w-3 h-3" />}
                    {isEvent ? '이벤트' : '투표'}
                  </span>
                  {item.anonymous && (
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-zinc-200 dark:bg-zinc-700 text-zinc-800 dark:text-zinc-200 shrink-0">익명</span>
                  )}
                  {scope === 'all' && item.mine && (
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 shrink-0">내 투표</span>
                  )}
                  <span className="text-[11px] font-bold text-zinc-500 dark:text-zinc-400 truncate min-w-0">{item.title || '제목 없음'}</span>
                </div>
                <p className="text-xs font-semibold text-zinc-900 dark:text-white leading-snug line-clamp-2 break-words">
                  {question || '질문'}
                  {item.question_count > 1 && <span className="text-zinc-500 dark:text-zinc-400"> 외 {item.question_count - 1}문항</span>}
                </p>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-zinc-500 dark:text-zinc-400">
                  <span className="inline-flex items-center gap-1">
                    <Users className="w-3.5 h-3.5" />
                    {item.participants.toLocaleString('ko-KR')}명 참여
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Clock className="w-3.5 h-3.5" />
                    {isOpen
                      ? item.closes_at
                        ? `${formatPollTime(item.closes_at)} 마감`
                        : '마감 시간 없음'
                      : `${formatPollTime(item.closed_at || item.closes_at || item.created_at)} 마감됨`}
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Calendar className="w-3.5 h-3.5" />
                    {new Date(item.created_at).toLocaleDateString()}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  <button type="button" onClick={() => onNavigate(postPathOf(item))} className={actionClass}>
                    글 보기
                  </button>
                  {isOpen && item.can_manage && (
                    <>
                      <button type="button" disabled={busy} onClick={() => setDeadline({ item, saving: false, error: null })} className={actionClass}>
                        마감 시간 변경
                      </button>
                      <button type="button" disabled={busy} onClick={() => askClose(item)} className={actionClass}>
                        지금 마감
                      </button>
                    </>
                  )}
                  {item.can_clone && (
                    <button type="button" disabled={busy} onClick={() => void clone(item)} className={actionClass}>
                      복제
                    </button>
                  )}
                  {item.can_export && (
                    <button type="button" disabled={busy} onClick={() => void exportCsv(item)} className={actionClass}>
                      엑셀 저장
                    </button>
                  )}
                  {busy && <Loader2 className="w-4 h-4 self-center animate-spin text-emerald-500" />}
                </div>
              </div>
            )
          })}
          {hasMore && (
            <button
              type="button"
              onClick={() => void load(items.length)}
              disabled={loading !== null}
              className="w-full min-h-10 rounded-xl text-xs font-bold border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition disabled:opacity-50"
            >
              {loading === 'more' ? '불러오는 중...' : `더 보기 (${POLL_LIST_PAGE}개씩)`}
            </button>
          )}
          {error && items.length > 0 && <p className="text-center text-[11px] font-semibold text-red-600 dark:text-red-400">{error}</p>}
        </div>
      )}

      {deadline && (
        <PollDeadlinePopup
          current={deadline.item.closes_at}
          saving={deadline.saving}
          error={deadline.error}
          onSave={(iso) => void saveDeadline(iso)}
          onClose={() => setDeadline(null)}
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
