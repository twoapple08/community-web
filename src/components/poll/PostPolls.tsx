'use client'

// 게시글 본문의 투표 자리표(<div data-sfa-poll>)에 투표 카드를 끼워 넣음

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { fetchPostPolls, pollIdsInContent, type PollView } from '@/lib/polls'
import PollCard from './PollCard'

const REFRESH_MS = 10 * 1000

export interface PostPollsState {
  /** none: 투표 없는 글 / missing: SQL 미적용 / error: 연결 문제 */
  status: 'none' | 'loading' | 'ready' | 'missing' | 'error'
  polls: PollView[]
  refresh: () => void
  replace: (poll: PollView) => void
}

/** 글에 든 투표를 불러오고, 화면을 보고 있는 동안 약 10초마다 결과를 새로 받음 */
export const usePostPolls = (postId: number | string | null, content: string, viewerId: string | null, live = true): PostPollsState => {
  const hasPolls = useMemo(() => postId !== null && pollIdsInContent(content).length > 0, [postId, content])
  const key = hasPolls ? `${postId}:${viewerId ?? ''}` : null
  const [loaded, setLoaded] = useState<{ key: string; status: 'ready' | 'missing' | 'error'; polls: PollView[] } | null>(null)
  // 투표 저장보다 먼저 보낸 조회가 늦게 도착해 새 결과를 덮어쓰지 않도록 번호로 구분
  const requestRef = useRef(0)

  const refresh = useCallback(async () => {
    if (!key || postId === null) return
    const id = ++requestRef.current
    const result = await fetchPostPolls(postId)
    if (id !== requestRef.current) return
    setLoaded((prev) => {
      if (result.ok) return { key, status: 'ready', polls: result.data }
      // 이미 보이던 결과는 잠깐 끊겨도 그대로 둠
      if (prev?.key === key && prev.status === 'ready') return prev
      return { key, status: result.error.code === 'MISSING' ? 'missing' : 'error', polls: [] }
    })
  }, [key, postId])

  // content 가 바뀌면(글 수정 저장) 투표도 다시 불러옴
  useEffect(() => {
    const timer = window.setTimeout(refresh, 0)
    return () => {
      window.clearTimeout(timer)
      requestRef.current += 1
    }
  }, [refresh, content])

  const current = loaded?.key === key ? loaded : null
  const shouldPoll = live && current?.status === 'ready' && current.polls.some((p) => !p.closed)
  useEffect(() => {
    if (!shouldPoll) return
    const tick = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    const timer = window.setInterval(tick, REFRESH_MS)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [shouldPoll, refresh])

  const replace = useCallback((poll: PollView) => {
    requestRef.current += 1
    setLoaded((prev) => (prev ? { ...prev, polls: prev.polls.map((p) => (p.id === poll.id ? poll : p)) } : prev))
  }, [])

  return {
    status: !key ? 'none' : current?.status ?? 'loading',
    polls: current?.polls ?? [],
    refresh: () => void refresh(),
    replace,
  }
}

interface PollMountsProps {
  containerRef: RefObject<HTMLElement | null>
  /** 자리표가 들어 있는, 화면에 그려진 본문 HTML (바뀌면 자리를 다시 찾음) */
  html: string
  state: PostPollsState
  readonly?: boolean
  isLoggedIn?: boolean
  checkBlocked?: () => Promise<boolean>
}

export default function PollMounts({ containerRef, html, state, readonly, isLoggedIn, checkBlocked }: PollMountsProps) {
  const [slots, setSlots] = useState<{ id: string; el: Element }[]>([])

  useLayoutEffect(() => {
    const seen = new Set<string>()
    const found: { id: string; el: Element }[] = []
    containerRef.current?.querySelectorAll('[data-sfa-poll]').forEach((el) => {
      const id = el.getAttribute('data-sfa-poll') || ''
      if (!id || seen.has(id)) return
      seen.add(id)
      found.push({ id, el })
    })
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 본문이 그려진 뒤에만 자리를 찾을 수 있음
    setSlots(found)
  }, [containerRef, html])

  return slots.map(({ id, el }, i) => {
    const poll = state.polls.find((p) => p.id === id)
    if (poll) {
      return createPortal(
        <PollCard
          poll={poll}
          mode={readonly ? 'readonly' : 'view'}
          isLoggedIn={isLoggedIn}
          onChange={state.replace}
          onRefresh={state.refresh}
          checkBlocked={checkBlocked}
        />,
        el,
        id
      )
    }
    if (state.status === 'loading' || state.status === 'error') {
      return createPortal(
        <div className="my-4 p-4 border border-zinc-300 dark:border-zinc-700 text-center text-xs text-zinc-500 dark:text-zinc-400">
          {state.status === 'loading' ? (
            '투표를 불러오는 중...'
          ) : (
            <>
              <span>투표를 불러오지 못했습니다.</span>
              {i === 0 && (
                <button type="button" onClick={state.refresh} className="ml-2 px-3 py-1.5 border border-current font-bold">
                  다시 시도
                </button>
              )}
            </>
          )}
        </div>,
        el,
        id
      )
    }
    return null
  })
}
