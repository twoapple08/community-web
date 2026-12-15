'use client'

// 투표 만들기·수정 창: 내용 / 규칙 / 꾸미기 탭 + 항상 보이는 미리보기 (PC·휴대폰 폭 전환)

import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ImagePlus, Loader2, Lock, Monitor, Plus, Smartphone, Trash2, X } from 'lucide-react'
import ColorWheel from '@/components/editor/ColorWheel'
import CustomPopup from '@/components/CustomPopup'
import { hexToRgba, hsvToRgb, parseCssColor, rgbToHex, rgbToHsv, type HSV } from '@/lib/colorUtils'
import { extractPlainText } from '@/lib/htmlText'
import { compressPostImage } from '@/lib/imageCompress'
import { uploadMedia } from '@/lib/mediaUpload'
import {
  createOption,
  createQuestion,
  DEFAULT_POLL_STYLE,
  draftToPreview,
  POLL_LIMITS,
  validatePoll,
  type PollDraft,
  type PollOption,
  type PollQuestion,
  type PollStyle,
} from '@/lib/polls'
import PollCard, { RichLabel } from './PollCard'
import { DeadlineInput } from './PollPopups'
import PollTextEditor from './PollTextEditor'

type TabKey = 'content' | 'rules' | 'style'
const TABS: { key: TabKey; label: string }[] = [
  { key: 'content', label: '내용' },
  { key: 'rules', label: '규칙' },
  { key: 'style', label: '꾸미기' },
]

// 실제 게시글 창에서 투표가 차지하는 폭 (360px 휴대폰 / PC)
const PREVIEW_WIDTH = { phone: 302, pc: 702 }
const inputBox = 'border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900'
const smallButton = 'min-h-9 px-2.5 py-1.5 text-xs font-bold border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40'

const move = <T,>(list: T[], from: number, to: number): T[] => {
  if (to < 0 || to >= list.length) return list
  const next = [...list]
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}

const uploadPollImage = async (original: File): Promise<string> => {
  const file = await compressPostImage(original)
  const ext = file.name.split('.').pop() || 'png'
  const url = await uploadMedia('posts', `${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`, file)
  if (!url) throw new Error('upload failed')
  return url
}

const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files')

/** 사진을 지우면 그 사진의 설명도 같이 지움 */
const removeImage = (o: PollOption, index: number): PollOption => {
  const captions = { ...o.captions }
  delete captions[o.images[index]]
  return { ...o, images: o.images.filter((_, n) => n !== index), captions }
}

interface PollBuilderProps {
  initial: PollDraft
  isNew: boolean
  /** 이 투표에 넣을 수 있는 문항 수 (글 하나에 합계 5개) */
  maxQuestions: number
  /** 사진 20장·사진별 설명을 쓸 수 있는지 (SQL 적용 여부) */
  canCaption: boolean
  /** 이벤트 투표 [회원에게 알리기] 를 쓸 수 있는지 (투표 2차 SQL 적용 여부) */
  canNotify?: boolean
  /** 입력할 때마다 (자동 임시 저장용) */
  onDraftChange?: (draft: PollDraft) => void
  onSave: (draft: PollDraft) => void
  onClose: () => void
}

export default function PollBuilder({ initial, isNew, maxQuestions, canCaption, canNotify = false, onDraftChange, onSave, onClose }: PollBuilderProps) {
  const [draft, setDraft] = useState(initial)
  const maxImages = canCaption ? POLL_LIMITS.maxImages : POLL_LIMITS.maxImagesOld
  const locked = Boolean(draft.locked || draft.closed)
  const [tab, setTab] = useState<TabKey>(locked ? 'style' : 'content')
  // 지금 글을 입력 중인 칸 (질문 id 또는 선택지 id). 에디터는 이 칸에만 띄움 → 선택지가 많아도 가벼움
  const [activeField, setActiveField] = useState<string | null>(isNew && !locked ? initial.questions[0]?.id ?? null : null)
  const [uploading, setUploading] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  const [askClose, setAskClose] = useState(false)

  // 자동 임시 저장
  const onDraftChangeRef = useRef(onDraftChange)
  useEffect(() => {
    onDraftChangeRef.current = onDraftChange
  })
  useEffect(() => {
    if (draft !== initial) onDraftChangeRef.current?.(draft)
  }, [draft, initial])

  // 뒤쪽 글쓰기 화면이 같이 스크롤되지 않게
  useEffect(() => {
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previous
    }
  }, [])

  const patch = (value: Partial<PollDraft>) => setDraft((d) => ({ ...d, ...value }))
  const patchStyle = (value: Partial<PollStyle>) => setDraft((d) => ({ ...d, style: { ...d.style, ...value } }))
  const patchQuestion = (id: string, fn: (q: PollQuestion) => PollQuestion) =>
    setDraft((d) => ({ ...d, questions: d.questions.map((q) => (q.id === id ? fn(q) : q)) }))
  const patchOption = (qid: string, oid: string, fn: (o: PollOption) => PollOption) =>
    patchQuestion(qid, (q) => ({ ...q, options: q.options.map((o) => (o.id === oid ? fn(o) : o)) }))

  const addImages = async (qid: string, option: PollOption, files: File[]) => {
    const room = Math.max(0, maxImages - option.images.length)
    if (files.length > room) setNotice(`사진은 선택지마다 ${maxImages}장까지입니다.${room > 0 ? ` 앞에서부터 ${room}장만 넣습니다.` : ''}`)
    if (room === 0) return
    let failed = 0
    setUploading((n) => n + 1)
    // 고른 순서대로 들어가도록 한 장씩
    for (const original of files.slice(0, room)) {
      try {
        const url = await uploadPollImage(original)
        patchOption(qid, option.id, (o) => (o.images.length < maxImages ? { ...o, images: [...o.images, url] } : o))
      } catch {
        failed += 1
      }
    }
    setUploading((n) => n - 1)
    if (failed > 0) setNotice(`사진 ${failed}장을 올리지 못했습니다. 연결을 확인하고 다시 넣어 주세요.`)
  }

  /** 끌어다 놓은 파일 중 사진만 넣음 */
  const dropImages = (qid: string, option: PollOption, files: File[]) => {
    const photos = files.filter((file) => file.type.startsWith('image/'))
    if (photos.length < files.length) setNotice('사진 파일만 넣을 수 있습니다.')
    if (photos.length > 0) void addImages(qid, option, photos)
  }

  const save = () => {
    const problem = locked && draft.closes_at === initial.closes_at ? null : validatePoll(draft)
    if (problem) {
      setNotice(problem)
      return
    }
    onSave(draft)
  }

  const requestClose = () => (draft === initial ? onClose() : setAskClose(true))

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="투표 만들기"
      // 선택지 칸을 빗나가 놓아도 브라우저가 사진 파일을 열면서 화면을 떠나지 않게
      onDragOver={(e) => {
        if (hasFiles(e)) e.preventDefault()
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        if (!locked) setNotice('사진은 [내용] 탭의 선택지 칸 위에 놓아 주세요.')
      }}
      className="fixed inset-0 z-[10800] flex flex-col bg-white dark:bg-zinc-950 text-zinc-900 dark:text-white"
    >
      <header className="shrink-0 flex items-center justify-between gap-2 px-4 py-2.5 border-b-2 border-zinc-900 dark:border-white">
        <h2 className="text-sm font-black min-w-0 truncate">
          {draft.kind === 'event' ? '이벤트 투표' : '일반 투표'} {isNew ? '만들기' : '수정'}
        </h2>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={save}
            disabled={uploading > 0}
            className="min-h-10 px-4 text-xs font-black text-white bg-blue-600 hover:bg-blue-500 disabled:opacity-50 inline-flex items-center gap-1.5"
          >
            {uploading > 0 && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {uploading > 0 ? '사진 올리는 중...' : isNew ? '글에 넣기' : '적용'}
          </button>
          <button type="button" onClick={requestClose} aria-label="닫기" className="p-2 hover:bg-zinc-100 dark:hover:bg-zinc-800">
            <X className="w-5 h-5" />
          </button>
        </div>
      </header>

      <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
        <PreviewPane draft={draft} />

        <div className="flex-1 min-h-0 min-w-0 flex flex-col lg:order-first lg:border-r border-zinc-300 dark:border-zinc-700">
          <div role="tablist" className="shrink-0 grid grid-cols-3 border-b border-zinc-300 dark:border-zinc-700">
            {TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={tab === t.key}
                onClick={() => setTab(t.key)}
                className={`min-h-11 text-sm font-bold border-b-2 ${tab === t.key ? 'border-blue-600 text-blue-600 dark:text-blue-400' : 'border-transparent text-zinc-500 dark:text-zinc-400'}`}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 pb-24 space-y-5">
            {locked && tab !== 'style' && (
              <p className="flex items-start gap-2 p-3 border border-amber-500 bg-amber-50 dark:bg-amber-950/30 text-xs font-semibold text-amber-800 dark:text-amber-200">
                <Lock className="w-4 h-4 shrink-0" />
                <span>
                  {draft.closed
                    ? '마감된 투표라 꾸미기만 바꿀 수 있습니다.'
                    : '이미 투표가 시작되어 질문·선택지·규칙은 바꿀 수 없습니다. 꾸미기와 마감 시간만 바꿀 수 있습니다.'}
                </span>
              </p>
            )}

            {tab === 'content' && (
              <fieldset disabled={locked} className="space-y-6 min-w-0 disabled:opacity-60">
                {draft.questions.map((q, qi) => (
                  <QuestionForm
                    key={q.id}
                    question={q}
                    title={draft.kind === 'event' ? `문항 ${qi + 1}` : '질문'}
                    locked={locked}
                    maxImages={maxImages}
                    canCaption={canCaption}
                    activeField={activeField}
                    setActiveField={setActiveField}
                    onChange={(fn) => patchQuestion(q.id, fn)}
                    onChangeOption={(oid, fn) => patchOption(q.id, oid, fn)}
                    onAddImages={(o, files) => void addImages(q.id, o, files)}
                    onDropImages={(o, files) => dropImages(q.id, o, files)}
                    onRemove={draft.questions.length > 1 ? () => patch({ questions: draft.questions.filter((x) => x.id !== q.id) }) : undefined}
                  />
                ))}
                {draft.kind === 'event' && draft.questions.length < maxQuestions && (
                  <button
                    type="button"
                    onClick={() => {
                      const q = createQuestion()
                      patch({ questions: [...draft.questions, q] })
                      setActiveField(q.id)
                    }}
                    className={`${smallButton} w-full min-h-11 inline-flex items-center justify-center gap-1.5`}
                  >
                    <Plus className="w-4 h-4" /> 문항 추가 ({draft.questions.length}/{maxQuestions})
                  </button>
                )}
              </fieldset>
            )}

            {tab === 'rules' && (
              <div className="space-y-5">
                <section className="space-y-2">
                  <h3 className="text-sm font-bold">마감 시간</h3>
                  <DeadlineInput value={draft.closes_at} onChange={(closes_at) => patch({ closes_at })} disabled={draft.closed} />
                  {!draft.closes_at && (
                    <p className="text-xs text-zinc-500 dark:text-zinc-400">정하지 않으면 글을 올린 뒤 투표의 [지금 마감] 버튼으로 직접 마감합니다.</p>
                  )}
                </section>
                <fieldset disabled={locked} className="divide-y divide-zinc-200 dark:divide-zinc-800 min-w-0 disabled:opacity-60">
                  {draft.kind === 'normal' ? (
                    <RuleSwitch label="복수 선택" desc="선택지를 여러 개 고를 수 있습니다." checked={draft.multiple} onChange={(multiple) => patch({ multiple })} />
                  ) : (
                    <p className="pb-3 text-xs text-zinc-600 dark:text-zinc-300">이벤트 투표는 문항마다 하나만 고르고, 모든 문항에 답해야 참여됩니다.</p>
                  )}
                  <RuleSwitch
                    label="익명 투표"
                    desc="누가 무엇을 골랐는지 관리자에게도 보이지 않고, 결과만 보입니다."
                    checked={draft.anonymous}
                    onChange={(anonymous) => patch({ anonymous })}
                  />
                  <RuleSwitch
                    label="마감 전 결과 숨기기"
                    desc="마감 전에는 글쓴이와 제작자·최고관리자만 결과를 봅니다."
                    checked={draft.hide_results}
                    onChange={(hide_results) => patch({ hide_results })}
                  />
                  <RuleSwitch
                    label="투표 변경 허용"
                    desc="마감 전에 선택을 바꾸거나 취소할 수 있습니다. 바꾼 표는 (편집됨)으로 표시됩니다."
                    checked={draft.allow_change}
                    onChange={(allow_change) => patch({ allow_change })}
                  />
                  <RuleSwitch
                    label="비로그인 참여 허용"
                    desc="같은 브라우저에서는 한 번만 투표되지만, 다른 브라우저로 다시 투표하는 것은 막을 수 없습니다. 상품이 걸린 투표는 끄는 것이 안전합니다."
                    checked={draft.allow_guest}
                    onChange={(allow_guest) => patch({ allow_guest })}
                  />
                </fieldset>
                {/* 알림은 투표가 시작된 뒤에도 켜고 끌 수 있음 (마감된 투표는 제외) */}
                {draft.kind === 'event' && canNotify && !draft.closed && (
                  <div className="border-t border-zinc-200 dark:border-zinc-800">
                    <RuleSwitch
                      label="회원에게 알리기"
                      desc={
                        draft.notified
                          ? '시작 알림은 이미 보냈습니다. 끄면 마감 24시간 전 알림을 보내지 않습니다.'
                          : '글을 올리면 모든 회원에게 알림을 한 번 보내고, 마감 24시간 전에 아직 참여하지 않은 회원에게 한 번 더 보냅니다. (마감 시간이 없거나 하루가 안 되면 마감 전 알림은 없음)'
                      }
                      checked={draft.notify_members === true}
                      onChange={(notify_members) => patch({ notify_members })}
                    />
                  </div>
                )}
              </div>
            )}

            {tab === 'style' && <StyleForm draft={draft} onChange={patchStyle} />}
          </div>
        </div>
      </div>

      <CustomPopup isOpen={notice !== null} title="투표 만들기" message={notice ?? ''} onConfirm={() => setNotice(null)} />
      <CustomPopup
        isOpen={askClose}
        type="confirm"
        title="투표 창 닫기"
        message="입력한 내용을 저장하지 않고 닫을까요?"
        confirmText="닫기"
        cancelText="계속 쓰기"
        isDanger
        onConfirm={onClose}
        onCancel={() => setAskClose(false)}
      />
    </div>,
    document.body
  )
}

// ---------------------------------------------------------------------
// 미리보기
// ---------------------------------------------------------------------
function PreviewPane({ draft }: { draft: PollDraft }) {
  const [device, setDevice] = useState<'phone' | 'pc'>('phone')
  const [isTall, setIsTall] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const [room, setRoom] = useState(PREVIEW_WIDTH.phone)

  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const observer = new ResizeObserver(([entry]) => setRoom(entry.contentRect.width))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const width = PREVIEW_WIDTH[device]
  const scale = Math.min(1, room / width)
  const deviceClass = (active: boolean) =>
    `min-h-9 px-2.5 text-xs font-bold inline-flex items-center gap-1 ${active ? 'bg-zinc-900 text-white dark:bg-white dark:text-black' : 'text-zinc-600 dark:text-zinc-300'}`

  return (
    <section
      aria-label="미리보기"
      className={`shrink-0 lg:shrink lg:flex-1 lg:h-auto min-w-0 flex flex-col border-b lg:border-b-0 border-zinc-300 dark:border-zinc-700 bg-zinc-100 dark:bg-black ${isTall ? 'h-[65dvh]' : 'h-[36dvh]'}`}
    >
      <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5">
        <span className="text-xs font-bold text-zinc-600 dark:text-zinc-300">미리보기</span>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => setIsTall(!isTall)} className="lg:hidden min-h-9 px-2 text-xs font-bold underline underline-offset-2">
            {isTall ? '작게' : '크게'}
          </button>
          <div className="flex border border-zinc-400 dark:border-zinc-600">
            <button type="button" aria-pressed={device === 'phone'} onClick={() => setDevice('phone')} className={deviceClass(device === 'phone')}>
              <Smartphone className="w-3.5 h-3.5" /> 휴대폰
            </button>
            <button type="button" aria-pressed={device === 'pc'} onClick={() => setDevice('pc')} className={deviceClass(device === 'pc')}>
              <Monitor className="w-3.5 h-3.5" /> PC
            </button>
          </div>
        </div>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 pb-4">
        <div ref={boxRef}>
          {/* 실제 게시글 본문과 같은 서식 (PostModal 의 본문 영역) */}
          <div style={{ width, zoom: scale }} className="mx-auto">
            <div className="prose dark:prose-invert max-w-none break-words text-zinc-800 dark:text-zinc-200 leading-relaxed bg-white dark:bg-zinc-900 py-px">
              <PollCard key={draft.multiple ? 'multiple' : 'single'} poll={draftToPreview({ ...draft, closed: false })} mode="preview" />
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

// ---------------------------------------------------------------------
// 내용
// ---------------------------------------------------------------------
/** 누르면 그 칸만 에디터로 바뀌는 글 입력칸 */
function TextField({ id, html, placeholder, maxChars, locked, activeField, setActiveField, onChange }: {
  id: string
  html: string
  placeholder: string
  maxChars: number
  locked: boolean
  activeField: string | null
  setActiveField: (id: string) => void
  onChange: (html: string) => void
}) {
  if (activeField === id && !locked) return <PollTextEditor html={html} onChange={onChange} label={placeholder} maxChars={maxChars} />
  return (
    <button type="button" onClick={() => setActiveField(id)} aria-label={`${extractPlainText(html) || placeholder} 편집`} className={`w-full min-h-11 px-3 py-2.5 text-left text-sm cursor-text ${inputBox}`}>
      {html ? <RichLabel html={html} /> : <span className="text-zinc-500 dark:text-zinc-400">{placeholder}</span>}
    </button>
  )
}

function QuestionForm({ question, title, locked, maxImages, canCaption, activeField, setActiveField, onChange, onChangeOption, onAddImages, onDropImages, onRemove }: {
  question: PollQuestion
  title: string
  locked: boolean
  maxImages: number
  canCaption: boolean
  activeField: string | null
  setActiveField: (id: string | null) => void
  onChange: (fn: (q: PollQuestion) => PollQuestion) => void
  onChangeOption: (optionId: string, fn: (o: PollOption) => PollOption) => void
  onAddImages: (option: PollOption, files: File[]) => void
  onDropImages: (option: PollOption, files: File[]) => void
  onRemove?: () => void
}) {
  const { options } = question
  // 지금 파일을 끌고 올라온 선택지
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const iconButton = 'min-w-9 min-h-9 flex items-center justify-center hover:bg-zinc-200 dark:hover:bg-zinc-800 disabled:opacity-30'

  return (
    <section className="space-y-3 min-w-0">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-bold">{title}</h3>
        {onRemove && (
          <button type="button" onClick={onRemove} className="min-h-9 px-2 text-xs font-bold text-red-600 dark:text-red-400">
            문항 삭제
          </button>
        )}
      </div>
      <TextField
        id={question.id}
        html={question.html}
        placeholder="질문을 입력하세요"
        maxChars={POLL_LIMITS.questionChars}
        locked={locked}
        activeField={activeField}
        setActiveField={setActiveField}
        onChange={(html) => onChange((q) => ({ ...q, html }))}
      />

      <h4 className="text-xs font-bold text-zinc-600 dark:text-zinc-300">
        선택지 ({options.length}/{POLL_LIMITS.maxOptions})
      </h4>
      <ul className="space-y-2.5">
        {options.map((o, i) => (
          <li
            key={o.id}
            onDragOver={(e) => {
              if (!locked && hasFiles(e)) setDropTarget(o.id)
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(null)
            }}
            // 글 입력칸 위에 놓아도 에디터가 먼저 처리하지 않도록 capture 단계에서 받음
            onDropCapture={(e) => {
              if (locked || !hasFiles(e)) return
              e.preventDefault()
              e.stopPropagation()
              setDropTarget(null)
              onDropImages(o, Array.from(e.dataTransfer.files))
            }}
            className={`p-2.5 space-y-2 border bg-zinc-50 dark:bg-zinc-900/50 ${dropTarget === o.id ? 'border-blue-600 outline-2 outline-dashed outline-blue-600' : 'border-zinc-300 dark:border-zinc-700'}`}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-zinc-500 dark:text-zinc-400">{i + 1}번</span>
              <div className="flex">
                <button type="button" aria-label={`${i + 1}번 선택지 위로`} disabled={i === 0} onClick={() => onChange((q) => ({ ...q, options: move(q.options, i, i - 1) }))} className={iconButton}>
                  <ArrowUp className="w-4 h-4" />
                </button>
                <button type="button" aria-label={`${i + 1}번 선택지 아래로`} disabled={i === options.length - 1} onClick={() => onChange((q) => ({ ...q, options: move(q.options, i, i + 1) }))} className={iconButton}>
                  <ArrowDown className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  aria-label={`${i + 1}번 선택지 삭제`}
                  disabled={options.length <= POLL_LIMITS.minOptions}
                  onClick={() => onChange((q) => ({ ...q, options: q.options.filter((x) => x.id !== o.id) }))}
                  className={`${iconButton} text-red-600 dark:text-red-400`}
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
            <TextField
              id={o.id}
              html={o.html}
              placeholder={o.images.length > 0 ? '선택지 글 (없어도 됩니다)' : '선택지를 입력하세요'}
              maxChars={POLL_LIMITS.optionChars}
              locked={locked}
              activeField={activeField}
              setActiveField={setActiveField}
              onChange={(html) => onChangeOption(o.id, (x) => ({ ...x, html }))}
            />
            {o.images.length > 0 && (
              <ul className="flex gap-2 overflow-x-auto pb-1">
                {o.images.map((src, k) => (
                  <li key={`${k}-${src}`} className={`shrink-0 ${canCaption ? 'w-36' : 'w-24'}`}>
                    <img src={src} alt={`${i + 1}번 선택지 사진 ${k + 1}`} loading="lazy" decoding="async" className="w-full aspect-square object-cover border border-zinc-300 dark:border-zinc-700" />
                    <div className="flex justify-between">
                      <button type="button" aria-label={`사진 ${k + 1} 앞으로`} disabled={k === 0} onClick={() => onChangeOption(o.id, (x) => ({ ...x, images: move(x.images, k, k - 1) }))} className="p-2 disabled:opacity-30">
                        <ArrowLeft className="w-4 h-4" />
                      </button>
                      <button type="button" aria-label={`사진 ${k + 1} 삭제`} onClick={() => onChangeOption(o.id, (x) => removeImage(x, k))} className="p-2 text-red-600 dark:text-red-400">
                        <Trash2 className="w-4 h-4" />
                      </button>
                      <button type="button" aria-label={`사진 ${k + 1} 뒤로`} disabled={k === o.images.length - 1} onClick={() => onChangeOption(o.id, (x) => ({ ...x, images: move(x.images, k, k + 1) }))} className="p-2 disabled:opacity-30">
                        <ArrowRight className="w-4 h-4" />
                      </button>
                    </div>
                    {canCaption && (
                      <textarea
                        aria-label={`${i + 1}번 선택지 사진 ${k + 1} 설명`}
                        value={o.captions?.[src] ?? ''}
                        onChange={(e) => onChangeOption(o.id, (x) => ({ ...x, captions: { ...x.captions, [src]: e.target.value } }))}
                        maxLength={POLL_LIMITS.captionChars}
                        rows={2}
                        placeholder="사진 설명 (선택)"
                        className={`block w-full px-2 py-1.5 text-xs resize-none placeholder:text-zinc-500 dark:placeholder:text-zinc-400 ${inputBox}`}
                      />
                    )}
                  </li>
                ))}
              </ul>
            )}
            {o.images.length < maxImages && (
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                <label className={`${smallButton} inline-flex items-center gap-1.5 ${locked ? 'pointer-events-none' : 'cursor-pointer'}`}>
                  <ImagePlus className="w-4 h-4" />
                  사진 추가 ({o.images.length}/{maxImages})
                  <input
                    type="file"
                    accept="image/*"
                    multiple
                    className="sr-only"
                    onChange={(e) => {
                      const files = Array.from(e.target.files ?? [])
                      e.target.value = ''
                      if (files.length > 0) onAddImages(o, files)
                    }}
                  />
                </label>
                {!locked && <span className="hidden lg:inline text-xs text-zinc-500 dark:text-zinc-400">또는 사진 파일을 이 칸에 끌어다 놓기</span>}
              </div>
            )}
          </li>
        ))}
      </ul>
      {options.length < POLL_LIMITS.maxOptions && (
        <button
          type="button"
          onClick={() => {
            const option = createOption()
            onChange((q) => ({ ...q, options: [...q.options, option] }))
            setActiveField(option.id)
          }}
          className={`${smallButton} w-full min-h-11 inline-flex items-center justify-center gap-1.5`}
        >
          <Plus className="w-4 h-4" /> 선택지 추가
        </button>
      )}
    </section>
  )
}

// ---------------------------------------------------------------------
// 규칙
// ---------------------------------------------------------------------
function RuleSwitch({ label, desc, checked, onChange }: { label: string; desc: string; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={checked} onClick={() => onChange(!checked)} className="w-full py-3 flex items-start justify-between gap-3 text-left">
      <span className="min-w-0">
        <span className="block text-sm font-bold">{label}</span>
        <span className="block text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">{desc}</span>
      </span>
      <span className={`shrink-0 mt-0.5 w-10 h-6 rounded-full p-0.5 transition-colors ${checked ? 'bg-blue-600' : 'bg-zinc-300 dark:bg-zinc-700'}`}>
        <span className={`block w-5 h-5 rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-4' : ''}`} />
      </span>
    </button>
  )
}

// ---------------------------------------------------------------------
// 꾸미기
// ---------------------------------------------------------------------
function Choice<T extends string>({ label, value, items, onChange }: { label: string; value: T; items: [T, string][]; onChange: (value: T) => void }) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-bold">{label}</h3>
      <div className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}>
        {items.map(([key, name]) => (
          <button
            key={key}
            type="button"
            aria-pressed={value === key}
            onClick={() => onChange(key)}
            className={`min-h-11 px-1 text-xs font-bold border ${value === key ? 'border-blue-600 bg-blue-600 text-white' : 'border-zinc-300 dark:border-zinc-700'}`}
          >
            {name}
          </button>
        ))}
      </div>
    </section>
  )
}

const COLOR_PRESETS = ['#ffffff', '#18181b', '#2563eb', '#059669', '#d97706', '#dc2626', '#db2777', '#7c3aed']

function ColorField({ label, value, fallback, onChange }: { label: string; value: string | null; fallback: string; onChange: (value: string | null) => void }) {
  const [hsv, setHsv] = useState<HSV | null>(null)
  const [hexDraft, setHexDraft] = useState<string | null>(null)

  const pickHsv = (next: HSV) => {
    setHsv(next)
    onChange(rgbToHex(hsvToRgb(next)))
  }
  const pickPreset = (color: string | null) => {
    if (hsv) setHsv(rgbToHsv(parseCssColor(color ?? fallback) ?? { r: 0, g: 0, b: 0 }))
    onChange(color)
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-bold">{label}</span>
        <button type="button" onClick={() => pickPreset(null)} disabled={value === null} className={smallButton}>
          기본색
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {COLOR_PRESETS.map((color) => (
          <button
            key={color}
            type="button"
            aria-label={`${label} ${color}`}
            aria-pressed={value === color}
            onClick={() => pickPreset(color)}
            className={`w-9 h-9 border ${value === color ? 'outline-2 outline-offset-1 outline-blue-600' : ''} border-zinc-400 dark:border-zinc-600`}
            style={{ backgroundColor: color }}
          />
        ))}
        <button
          type="button"
          aria-expanded={hsv !== null}
          onClick={() => setHsv(hsv ? null : rgbToHsv(parseCssColor(value ?? fallback) ?? { r: 0, g: 0, b: 0 }))}
          className={`${smallButton} inline-flex items-center gap-1.5`}
        >
          <span className="w-4 h-4 border border-zinc-400" style={{ backgroundColor: value ?? fallback }} />
          {hsv ? '접기' : '직접 고르기'}
        </button>
      </div>
      {hsv && (
        <div className="p-3 space-y-3 border border-zinc-300 dark:border-zinc-700">
          <ColorWheel hsv={hsv} onChange={pickHsv} maxSize={220} ariaLabel={label} />
          <input
            type="text"
            aria-label={`${label} 색 코드`}
            value={hexDraft ?? value ?? fallback}
            onChange={(e) => {
              setHexDraft(e.target.value)
              const rgba = hexToRgba(e.target.value)
              if (rgba) pickHsv(rgbToHsv(rgba))
            }}
            onBlur={() => setHexDraft(null)}
            className={`w-28 min-h-9 px-2 text-xs font-mono ${inputBox}`}
          />
        </div>
      )}
    </div>
  )
}

function StyleForm({ draft, onChange }: { draft: PollDraft; onChange: (value: Partial<PollStyle>) => void }) {
  const { style } = draft
  const hasPhotos = draft.questions.some((q) => q.options.some((o) => o.images.length > 0))
  const group = (title: string, children: ReactNode) => (
    <section className="space-y-4">
      <h3 className="text-sm font-bold">{title}</h3>
      {children}
    </section>
  )

  return (
    <div className="space-y-6">
      <Choice
        label="선택지 배열"
        value={style.layout}
        items={[
          ['list', '세로 목록'],
          ['grid', '2칸 바둑판'],
          ['row', '가로 나열'],
        ]}
        onChange={(layout) => onChange({ layout })}
      />
      {hasPhotos && (
        <>
          {style.layout !== 'list' && (
            <p className="text-xs text-zinc-500 dark:text-zinc-400">사진이 있으면 휴대폰에서는 사진이 작아지지 않게 한 줄에 하나씩 보입니다.</p>
          )}
          <Choice
            label="사진 크기"
            value={style.photo}
            items={[
              ['small', '작게'],
              ['medium', '보통'],
              ['large', '크게'],
            ]}
            onChange={(photo) => onChange({ photo })}
          />
        </>
      )}
      <Choice
        label="투표 크기 (PC)"
        value={style.width}
        items={[
          ['full', '꽉 차게'],
          ['wide', '보통'],
          ['narrow', '좁게'],
        ]}
        onChange={(width) => onChange({ width })}
      />
      <Choice
        label="모서리"
        value={style.radius}
        items={[
          ['none', '직각'],
          ['small', '조금 둥글게'],
          ['large', '많이 둥글게'],
        ]}
        onChange={(radius) => onChange({ radius })}
      />
      <Choice
        label="테두리 두께"
        value={String(style.borderWidth)}
        items={[
          ['0', '없음'],
          ['1', '얇게'],
          ['3', '보통'],
          ['6', '두껍게'],
        ]}
        onChange={(value) => onChange({ borderWidth: Number(value) })}
      />
      {group(
        '색',
        <>
          <ColorField label="배경색" value={style.bg} fallback="#fafafa" onChange={(bg) => onChange({ bg })} />
          <ColorField label="글자색" value={style.text} fallback="#18181b" onChange={(text) => onChange({ text })} />
          <ColorField label="테두리 색" value={style.border} fallback="#d4d4d8" onChange={(border) => onChange({ border })} />
          <ColorField label="결과 막대·버튼 색" value={style.bar} fallback={draft.kind === 'event' ? '#d97706' : '#2563eb'} onChange={(bar) => onChange({ bar })} />
        </>
      )}
      <button type="button" onClick={() => onChange(DEFAULT_POLL_STYLE)} className={`${smallButton} w-full min-h-11`}>
        꾸미기 모두 초기화
      </button>
    </div>
  )
}
