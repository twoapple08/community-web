// 게시글 투표 (일반 / 이벤트)
// - 글 본문에는 <div data-sfa-poll="투표id"></div> 자리표만 들어가고, 내용과 표는 DB 에 따로 저장
// - 모든 읽기/쓰기는 SQL 함수(sfaclan_update_2026-12-13_polls.sql)로만 함
// - SQL 을 아직 적용하지 않았으면 fetchPollCaps 가 null → [투표] 버튼이 보이지 않음

import { supabase } from '@/lib/supabase'
import { getViewerKey } from '@/lib/postViews'
import { parseCssColor } from '@/lib/colorUtils'
import { extractPlainText } from '@/lib/htmlText'

export const POLL_LIMITS = {
  /** 글 하나의 문항 합계 (일반 투표 5개 또는 이벤트 문항 5개) */
  questionsPerPost: 5,
  minOptions: 2,
  maxOptions: 20,
  maxImages: 20,
  /** 사진 20장·설명이 들어간 SQL 을 아직 적용하지 않은 동안 */
  maxImagesOld: 10,
  captionChars: 200,
  questionChars: 200,
  optionChars: 100,
} as const

export type PollKind = 'normal' | 'event'
export type PollLayout = 'list' | 'grid' | 'row'
export type PollWidth = 'full' | 'wide' | 'narrow'
export type PollPhotoSize = 'small' | 'medium' | 'large'
export type PollRadius = 'none' | 'small' | 'large'

export interface PollStyle {
  /** null = 사이트 기본색 (다크/라이트 자동) */
  bg: string | null
  text: string | null
  border: string | null
  bar: string | null
  borderWidth: number
  radius: PollRadius
  layout: PollLayout
  width: PollWidth
  photo: PollPhotoSize
}

export interface PollOption {
  id: string
  html: string
  images: string[]
  /** 사진별 설명 (선택). 사진 주소 → 글 */
  captions?: Record<string, string>
}

export interface PollQuestion {
  id: string
  html: string
  options: PollOption[]
}

/** 만들거나 고치는 중인 투표 (임시보관·자동 저장에도 이 모양 그대로 저장) */
export interface PollDraft {
  id: string
  kind: PollKind
  multiple: boolean
  anonymous: boolean
  hide_results: boolean
  allow_change: boolean
  allow_guest: boolean
  closes_at: string | null
  questions: PollQuestion[]
  style: PollStyle
  /** 첫 표가 들어와 질문·선택지·규칙을 바꿀 수 없음 */
  locked?: boolean
  closed?: boolean
  /** 지금까지 참여한 사람 수 (삭제 확인창에 표시) */
  voteCount?: number
  /** 이벤트 투표: 시작할 때와 마감 24시간 전에 회원에게 알림 (투표 2차) */
  notify_members?: boolean
  /** 이벤트 투표: 시작 알림을 이미 보냄 */
  notified?: boolean
}

export interface PollCount {
  /** 회원 표 */
  m: number
  /** 비로그인 표 */
  g: number
  /** 편집된 표 */
  e: number
}

export type PollAnswers = Record<string, string[]>

/** 서버가 지금 보는 사람에게 맞춰 돌려준 투표 */
export interface PollView extends PollDraft {
  closed_at: string | null
  closed: boolean
  locked: boolean
  can_manage: boolean
  can_see_voters: boolean
  members: number
  guests: number
  edited: number
  /** null = 마감 전 숨김 */
  counts: Record<string, PollCount> | null
  mine: { answers: PollAnswers; edited: boolean } | null
  browser_used: boolean
  /** 복제할 수 있는지 (만든 사람, 제작자·최고관리자. 이벤트는 제작자·최고관리자만). 2차 SQL 전에는 false */
  can_clone: boolean
  /** 결과를 내려받을 수 있는지 (만든 사람, 제작자·최고관리자) */
  can_export: boolean
}

export interface PollCaps {
  canEvent: boolean
  /** 사진 20장과 사진별 설명을 쓸 수 있는지 */
  canCaption: boolean
  /** 투표 2차 (복제·투표 관리·내려받기·이벤트 알림)를 쓸 수 있는지 */
  canManage: boolean
}

// ---------------------------------------------------------------------
// 기본값 / 정리
// ---------------------------------------------------------------------
export const DEFAULT_POLL_STYLE: PollStyle = {
  bg: null,
  text: null,
  border: null,
  bar: null,
  borderWidth: 1,
  radius: 'small',
  layout: 'list',
  width: 'full',
  photo: 'medium',
}

/** crypto.randomUUID 는 https 에서만 되므로 예비 방법 포함 */
export const newPollId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export const createOption = (): PollOption => ({ id: newPollId(), html: '', images: [] })
export const createQuestion = (): PollQuestion => ({ id: newPollId(), html: '', options: [createOption(), createOption()] })
export const createPoll = (kind: PollKind): PollDraft => ({
  id: newPollId(),
  kind,
  multiple: false,
  anonymous: false,
  hide_results: false,
  allow_change: true,
  allow_guest: true,
  closes_at: null,
  questions: [createQuestion()],
  style: { ...DEFAULT_POLL_STYLE },
  // 이벤트는 기본으로 회원에게 알림 (만들기 창 [규칙] 탭에서 끌 수 있음)
  ...(kind === 'event' && { notify_members: true }),
})

/** 복제: 질문·선택지·사진·규칙·꾸미기만 그대로, 새 id. 표·마감 시간·알림 기록은 가져오지 않음 */
export const clonePoll = (source: PollDraft): PollDraft => ({
  id: newPollId(),
  kind: source.kind,
  multiple: source.multiple,
  anonymous: source.anonymous,
  hide_results: source.hide_results,
  allow_change: source.allow_change,
  allow_guest: source.allow_guest,
  closes_at: null,
  questions: source.questions.map((q) => ({
    id: newPollId(),
    html: q.html,
    options: q.options.map((o) => ({
      id: newPollId(),
      html: o.html,
      images: [...o.images],
      ...(o.captions && Object.keys(o.captions).length > 0 && { captions: { ...o.captions } }),
    })),
  })),
  style: { ...source.style },
  ...(source.kind === 'event' && { notify_members: source.notify_members !== false }),
})

const oneOf = <T extends string>(value: unknown, list: readonly T[], fallback: T): T =>
  list.includes(value as T) ? (value as T) : fallback
const safeColor = (value: unknown): string | null => (typeof value === 'string' && parseCssColor(value) ? value : null)
const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const asText = (value: unknown): string => (typeof value === 'string' ? value : '')

/** 저장된 꾸미기 값을 허용된 값만 남겨 정리 (색은 실제 색일 때만 → CSS 주입 방지) */
export const normalizePollStyle = (raw: unknown): PollStyle => {
  const s = asObject(raw)
  const borderWidth = Number(s.borderWidth ?? 1)
  return {
    bg: safeColor(s.bg),
    text: safeColor(s.text),
    border: safeColor(s.border),
    bar: safeColor(s.bar),
    borderWidth: Number.isFinite(borderWidth) ? Math.min(6, Math.max(0, Math.round(borderWidth))) : 1,
    radius: oneOf(s.radius, ['none', 'small', 'large'], 'small'),
    layout: oneOf(s.layout, ['list', 'grid', 'row'], 'list'),
    width: oneOf(s.width, ['full', 'wide', 'narrow'], 'full'),
    photo: oneOf(s.photo, ['small', 'medium', 'large'], 'medium'),
  }
}

const normalizeDraft = (raw: unknown): PollDraft | null => {
  const p = asObject(raw)
  const id = asText(p.id)
  const questions = asArray(p.questions).map((item) => {
    const q = asObject(item)
    return {
      id: asText(q.id),
      html: asText(q.html),
      options: asArray(q.options).map((entry) => {
        const o = asObject(entry)
        const images = asArray(o.images).filter((src): src is string => typeof src === 'string' && /^https?:\/\//i.test(src))
        const captions = Object.entries(asObject(o.captions)).filter((c): c is [string, string] => typeof c[1] === 'string' && images.includes(c[0]))
        return {
          id: asText(o.id),
          html: asText(o.html),
          images,
          ...(captions.length > 0 && { captions: Object.fromEntries(captions) }),
        }
      }),
    }
  })
  if (!id || questions.length === 0) return null
  return {
    id,
    kind: p.kind === 'event' ? 'event' : 'normal',
    multiple: p.kind !== 'event' && p.multiple === true,
    anonymous: p.anonymous === true,
    hide_results: p.hide_results === true,
    allow_change: p.allow_change !== false,
    allow_guest: p.allow_guest !== false,
    closes_at: asText(p.closes_at) || null,
    questions,
    style: normalizePollStyle(p.style),
    locked: p.locked === true,
    closed: p.closed === true,
    voteCount: Number(p.voteCount) || 0,
    ...(p.kind === 'event' && { notify_members: p.notify_members === true, notified: p.notified === true }),
  }
}

export const normalizeDrafts = (raw: unknown): PollDraft[] =>
  asArray(raw)
    .map(normalizeDraft)
    .filter((p): p is PollDraft => p !== null)

const normalizeView = (raw: unknown): PollView | null => {
  const draft = normalizeDraft(raw)
  if (!draft) return null
  const p = asObject(raw)
  const mine = p.mine ? asObject(p.mine) : null
  return {
    ...draft,
    closed_at: asText(p.closed_at) || null,
    closed: p.closed === true,
    locked: p.locked === true,
    can_manage: p.can_manage === true,
    can_see_voters: p.can_see_voters === true,
    members: Number(p.members) || 0,
    guests: Number(p.guests) || 0,
    edited: Number(p.edited) || 0,
    counts: p.counts ? (p.counts as Record<string, PollCount>) : null,
    mine: mine ? { answers: asObject(mine.answers) as PollAnswers, edited: mine.edited === true } : null,
    browser_used: p.browser_used === true,
    can_clone: p.can_clone === true,
    can_export: p.can_export === true,
  }
}

/** 올라간 투표 → 수정용 */
export const viewToDraft = (v: PollView): PollDraft => ({
  id: v.id,
  kind: v.kind,
  multiple: v.multiple,
  anonymous: v.anonymous,
  hide_results: v.hide_results,
  allow_change: v.allow_change,
  allow_guest: v.allow_guest,
  closes_at: v.closes_at,
  questions: v.questions,
  style: v.style,
  locked: v.locked,
  closed: v.closed,
  voteCount: v.members + v.guests,
  ...(v.kind === 'event' && { notify_members: v.notify_members === true, notified: v.notified === true }),
})

/** 만드는 중인 투표 → 미리보기용 (아직 표가 없는 상태) */
export const draftToPreview = (d: PollDraft): PollView => ({
  ...d,
  closed_at: null,
  closed: d.closed === true,
  locked: d.locked === true,
  can_manage: false,
  can_see_voters: false,
  members: 0,
  guests: 0,
  edited: 0,
  counts: d.hide_results ? null : {},
  mine: null,
  browser_used: false,
  can_clone: false,
  can_export: false,
})

/** 만들기 창에서 입력한 내용 확인. 문제가 없으면 null */
export const validatePoll = (d: PollDraft): string | null => {
  for (const [i, q] of d.questions.entries()) {
    const label = d.kind === 'event' ? `문항 ${i + 1}의 ` : ''
    const text = extractPlainText(q.html)
    if (!text) return `${label}질문을 입력해 주세요.`
    if (text.length > POLL_LIMITS.questionChars) return `${label}질문은 ${POLL_LIMITS.questionChars}자까지 쓸 수 있습니다.`
    if (q.options.length < POLL_LIMITS.minOptions) return `${label}선택지는 ${POLL_LIMITS.minOptions}개 이상 필요합니다.`
    for (const [j, o] of q.options.entries()) {
      const optionText = extractPlainText(o.html)
      if (!optionText && o.images.length === 0) return `${label}${j + 1}번 선택지에 글이나 사진을 넣어 주세요.`
      if (optionText.length > POLL_LIMITS.optionChars) return `${label}${j + 1}번 선택지는 ${POLL_LIMITS.optionChars}자까지 쓸 수 있습니다.`
    }
  }
  if (!d.closed && d.closes_at && new Date(d.closes_at).getTime() <= Date.now()) return '마감 시간은 지금보다 뒤여야 합니다.'
  return null
}

// ---------------------------------------------------------------------
// 글 본문의 자리표
// ---------------------------------------------------------------------
const PLACEHOLDER_RE = /<div[^>]*\sdata-sfa-poll="([^"]*)"[^>]*><\/div>/gi

export const pollIdsInContent = (html: string): string[] =>
  Array.from((html || '').matchAll(PLACEHOLDER_RE), (m) => m[1]).filter((id, i, all) => id && all.indexOf(id) === i)

/** 저장 직전: 본문에 남아 있는 투표만 순서대로 고르고, 주인 없는·중복된 자리표는 지움 */
export const preparePolls = (html: string, drafts: PollDraft[]): { content: string; polls: PollDraft[] } => {
  const polls: PollDraft[] = []
  const content = html.replace(PLACEHOLDER_RE, (_, id: string) => {
    const draft = drafts.find((d) => d.id === id)
    if (!draft || polls.includes(draft)) return ''
    polls.push(draft)
    return `<div data-sfa-poll="${id}"></div>`
  })
  return { content, polls }
}

// ---------------------------------------------------------------------
// 서버 호출
// ---------------------------------------------------------------------
export interface PollError {
  /** SQL 함수가 알려 준 종류 (SFA_POLL_ 뒤의 이름). 'NETWORK' = 연결 문제, 'MISSING' = SQL 미적용 */
  code: string
  message: string
}
export type PollResult<T> = { ok: true; data: T } | { ok: false; error: PollError }

interface RpcResponse {
  data: unknown
  error: { message?: string; code?: string } | null
  status?: number
}

const toPollError = (error: { message?: string; code?: string }, status?: number): PollError => {
  const message = error.message || ''
  const known = message.match(/SFA_POLL_([A-Z_]+):\s*([\s\S]*)/)
  if (known) return { code: known[1], message: known[2] }
  if (error.code === 'PGRST202' || error.code === '42883') return { code: 'MISSING', message: '투표 기능이 아직 준비되지 않았습니다.' }
  if (!error.code || !status || status >= 500) {
    return { code: 'NETWORK', message: '연결이 불안정해 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.' }
  }
  return { code: 'UNKNOWN', message: message || '알 수 없는 오류가 발생했습니다.' }
}

/** 연결 문제일 때만 한 번 더 시도 (서버가 같은 요청을 두 번 받아도 한 번만 저장하므로 안전) */
const callRpc = async <T>(name: string, args: Record<string, unknown>, map: (data: unknown) => T): Promise<PollResult<T>> => {
  let last: PollError = { code: 'NETWORK', message: '' }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 700))
    try {
      const { data, error, status } = (await supabase.rpc(name, args)) as RpcResponse
      if (!error) return { ok: true, data: map(data) }
      last = toPollError(error, status)
    } catch {
      last = toPollError({})
    }
    if (last.code !== 'NETWORK') break
  }
  return { ok: false, error: last }
}

const mapView = (data: unknown): PollView => {
  const view = normalizeView(data)
  if (!view) throw new Error('invalid poll')
  return view
}

/** 투표 기능 사용 가능 여부. SQL 미적용이거나 실패하면 null */
export const fetchPollCaps = async (): Promise<PollCaps | null> => {
  const result = await callRpc('sfa_poll_caps', {}, (data) => ({
    canEvent: asObject(data).can_event === true,
    canCaption: Number(asObject(data).version) >= 2,
    canManage: Number(asObject(data).version) >= 3,
  }))
  return result.ok ? result.data : null
}

export const fetchPostPolls = (postId: number | string) =>
  callRpc('sfa_get_post_polls', { p_post_id: Number(postId), p_viewer_key: getViewerKey() }, (data) =>
    asArray(data)
      .map(normalizeView)
      .filter((p): p is PollView => p !== null)
  )

/** answers 가 빈 객체면 투표 취소 */
export const castPollVote = (pollId: string, answers: PollAnswers) =>
  callRpc('sfa_cast_poll_vote', { p_poll_id: pollId, p_viewer_key: getViewerKey(), p_answers: answers }, mapView)

export const closePoll = (pollId: string) =>
  callRpc('sfa_close_poll', { p_poll_id: pollId, p_viewer_key: getViewerKey() }, mapView)

export const setPollDeadline = (pollId: string, closesAt: string | null) =>
  callRpc('sfa_set_poll_deadline', { p_poll_id: pollId, p_closes_at: closesAt, p_viewer_key: getViewerKey() }, mapView)

export interface PollVoters {
  users: { user_id: string; nickname: string | null; edited: boolean }[]
  total: number
  withdrawn: number
  guests: number
}

export const fetchPollVoters = (pollId: string, optionId: string, offset: number) =>
  callRpc('sfa_get_poll_voters', { p_poll_id: pollId, p_option_id: optionId, p_offset: offset }, (data) => {
    const d = asObject(data)
    return {
      users: asArray(d.users) as PollVoters['users'],
      total: Number(d.total) || 0,
      withdrawn: Number(d.withdrawn) || 0,
      guests: Number(d.guests) || 0,
    } satisfies PollVoters
  })

const toPayload = (d: PollDraft) => ({
  id: d.id,
  kind: d.kind,
  multiple: d.multiple,
  anonymous: d.anonymous,
  hide_results: d.hide_results,
  allow_change: d.allow_change,
  allow_guest: d.allow_guest,
  closes_at: d.closes_at,
  questions: d.questions,
  style: d.style,
  // 2차 SQL 전에는 서버가 무시함
  notify_members: d.kind === 'event' && d.notify_members === true,
})

/** 글과 투표를 한 번에 저장 (postId 가 null 이면 새 글). 같은 요청을 다시 보내도 글은 하나만 생김 */
export const savePostWithPolls = (postId: number | string | null, post: Record<string, unknown>, polls: PollDraft[]) =>
  callRpc(
    'sfa_save_post_with_polls',
    { p_post_id: postId === null ? null : Number(postId), p_post: post, p_polls: polls.map(toPayload) },
    (data) => Number(data)
  )

// ---------------------------------------------------------------------
// 표시 도우미
// ---------------------------------------------------------------------
export const formatPollTime = (iso: string): string =>
  new Date(iso).toLocaleString('ko-KR', { month: 'long', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit' })

/** ISO ↔ <input type="datetime-local"> (기기 시간대 기준) */
export const isoToLocalInput = (iso: string | null): string => {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}
export const localInputToIso = (value: string): string | null => {
  if (!value) return null
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

// ---------------------------------------------------------------------
// 투표 2차: 투표 관리 목록 / 결과 내려받기
// ---------------------------------------------------------------------
export type PollListStatus = 'open' | 'closed'
export type PollListScope = 'mine' | 'all'

export interface PollListItem {
  id: string
  kind: PollKind
  post_id: number
  post_no: number | null
  feed_type: string | null
  /** 글 제목 */
  title: string
  /** 첫 질문 (서식 HTML) */
  question_html: string
  question_count: number
  closes_at: string | null
  closed_at: string | null
  created_at: string
  anonymous: boolean
  hide_results: boolean
  participants: number
  mine: boolean
  can_manage: boolean
  can_export: boolean
  can_clone: boolean
}

export interface PollListPage {
  items: PollListItem[]
  hasMore: boolean
  /** 제작자·최고관리자 ([전체] 를 볼 수 있음) */
  canAll: boolean
}

export const POLL_LIST_PAGE = 20

export const fetchPollList = (status: PollListStatus, scope: PollListScope, query: string, offset: number) =>
  callRpc('sfa_list_polls', { p_status: status, p_scope: scope, p_query: query.trim() || null, p_offset: offset }, (data): PollListPage => {
    const d = asObject(data)
    const items = asArray(d.items).map((entry): PollListItem => {
      const o = asObject(entry)
      return {
        id: asText(o.id),
        kind: o.kind === 'event' ? 'event' : 'normal',
        post_id: Number(o.post_id),
        post_no: o.post_no === null || o.post_no === undefined || o.post_no === '' ? null : Number(o.post_no),
        feed_type: asText(o.feed_type) || null,
        title: asText(o.title),
        question_html: asText(o.question_html),
        question_count: Number(o.question_count) || 1,
        closes_at: asText(o.closes_at) || null,
        closed_at: asText(o.closed_at) || null,
        created_at: asText(o.created_at),
        anonymous: o.anonymous === true,
        hide_results: o.hide_results === true,
        participants: Number(o.participants) || 0,
        mine: o.mine === true,
        can_manage: o.can_manage === true,
        can_export: o.can_export === true,
        can_clone: o.can_clone === true,
      }
    })
    return { items, hasMore: d.has_more === true, canAll: d.can_all === true }
  })

export interface PollExportBallot {
  nickname: string | null
  /** member: 회원 / withdrawn: 탈퇴한 회원 / guest: 비로그인 */
  state: 'member' | 'withdrawn' | 'guest'
  answers: PollAnswers
  edited: string[]
  created_at: string
  updated_at: string
}

export interface PollExport {
  poll: PollDraft & { closed_at: string | null; closed: boolean; created_at: string }
  post: { id: number; title: string; feed_type: string | null; post_no: number | null }
  members: number
  guests: number
  counts: Record<string, PollCount>
  /** 익명 투표는 null (누가 골랐는지 서버가 보내지 않음) */
  ballots: PollExportBallot[] | null
  exported_at: string
}

export const fetchPollExport = (pollId: string) =>
  callRpc('sfa_poll_export', { p_poll_id: pollId }, (data): PollExport => {
    const d = asObject(data)
    const raw = asObject(d.poll)
    const draft = normalizeDraft(raw)
    if (!draft) throw new Error('invalid poll')
    const post = asObject(d.post)
    return {
      poll: { ...draft, closed_at: asText(raw.closed_at) || null, closed: raw.closed === true, created_at: asText(raw.created_at) },
      post: {
        id: Number(post.id),
        title: asText(post.title),
        feed_type: asText(post.feed_type) || null,
        post_no: post.post_no === null || post.post_no === undefined || post.post_no === '' ? null : Number(post.post_no),
      },
      members: Number(d.members) || 0,
      guests: Number(d.guests) || 0,
      counts: asObject(d.counts) as Record<string, PollCount>,
      ballots: Array.isArray(d.ballots)
        ? d.ballots.map((entry) => {
            const b = asObject(entry)
            return {
              nickname: asText(b.nickname) || null,
              state: b.state === 'guest' ? 'guest' : b.state === 'withdrawn' ? 'withdrawn' : 'member',
              answers: asObject(b.answers) as PollAnswers,
              edited: asArray(b.edited).filter((x): x is string => typeof x === 'string'),
              created_at: asText(b.created_at),
              updated_at: asText(b.updated_at),
            }
          })
        : null,
      exported_at: asText(d.exported_at),
    }
  })

// ---------------------------------------------------------------------
// 글쓰기 화면으로 넘기는 내용 (복제한 투표 / 결과 이미지를 넣은 새 글)
// - 주소에 담기에는 길어서 이 탭의 sessionStorage 에 잠깐 두고, 글쓰기 화면이 한 번 읽고 지움
// ---------------------------------------------------------------------
export interface WritePrefill {
  feed?: 'community' | 'clan'
  /** 만들기 창을 이 투표로 바로 엶 (복제) */
  poll?: PollDraft
  /** 본문 (결과 이미지 등) */
  html?: string
}

const PREFILL_KEY = 'sfa_write_prefill'

export const setWritePrefill = (prefill: WritePrefill): boolean => {
  try {
    sessionStorage.setItem(PREFILL_KEY, JSON.stringify({ ...prefill, at: Date.now() }))
    return true
  } catch {
    return false
  }
}

export const takeWritePrefill = (): WritePrefill | null => {
  try {
    const raw = sessionStorage.getItem(PREFILL_KEY)
    sessionStorage.removeItem(PREFILL_KEY)
    if (!raw) return null
    const p = asObject(JSON.parse(raw))
    // 10분이 지난 것은 버림 (예전에 열다 만 것이 갑자기 나타나지 않게)
    if (!(Number(p.at) > Date.now() - 10 * 60 * 1000)) return null
    const poll = p.poll ? normalizeDraft(p.poll) : null
    return {
      feed: p.feed === 'clan' ? 'clan' : p.feed === 'community' ? 'community' : undefined,
      ...(poll && { poll }),
      ...(typeof p.html === 'string' && p.html && { html: p.html }),
    }
  } catch {
    return null
  }
}

/** 지금 보고 있는 글의 피드와 주소 (/community/123, /clan/45). 글 화면이 아니면 null */
export const currentPostLocation = (): { feed: 'community' | 'clan'; url: string } | null => {
  if (typeof window === 'undefined') return null
  const m = window.location.pathname.match(/^\/(community|clan)\/(\d+)\/?$/)
  if (!m) return null
  return { feed: m[1] as 'community' | 'clan', url: `${window.location.origin}/${m[1]}/${m[2]}` }
}
