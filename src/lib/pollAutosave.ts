// 투표가 든 글을 쓰는 동안 이 기기에 자동 저장 (서버의 [임시보관]과 별개, 글을 등록하면 지움)

import { normalizeDrafts, type PollDraft } from '@/lib/polls'

const STORAGE_KEY = 'sfa_poll_post_autosave'

export interface PollAutosave {
  userId: string
  savedAt: string
  feedType: 'clan' | 'community'
  board: string
  title: string
  content: string
  tags: string[]
  thumbnail: string | null
  isPreviewHidden: boolean
  polls: PollDraft[]
  /** 만들기 창에서 입력하던 투표 */
  pendingPoll: PollDraft | null
}

export const savePollAutosave = (value: PollAutosave) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value))
  } catch {}
}

export const clearPollAutosave = () => {
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {}
}

/** 같은 계정이 저장한 것만 돌려줌 */
export const loadPollAutosave = (userId: string): PollAutosave | null => {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null') as Partial<PollAutosave> | null
    if (!raw || raw.userId !== userId) return null
    return {
      userId,
      savedAt: raw.savedAt || new Date().toISOString(),
      feedType: raw.feedType === 'clan' ? 'clan' : 'community',
      board: raw.board || '',
      title: raw.title || '',
      content: raw.content || '',
      tags: Array.isArray(raw.tags) ? raw.tags : [],
      thumbnail: raw.thumbnail || null,
      isPreviewHidden: raw.isPreviewHidden === true,
      polls: normalizeDrafts(raw.polls),
      pendingPoll: normalizeDrafts([raw.pendingPoll])[0] ?? null,
    }
  } catch {
    return null
  }
}
