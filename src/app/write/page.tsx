'use client'

import { useState, useEffect, useRef, Suspense } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { supabase } from '@/lib/supabase'
import Editor from '@/components/Editor'
import FreezeModal from '@/components/FreezeModal'
import CustomPopup from '@/components/CustomPopup'
import { Send, ArrowLeft, Check, EyeOff, Save, FileDown, Clock, Trash2, ShieldAlert, Mail } from 'lucide-react'
import Link from 'next/link'
import { isCreatorEmail } from '@/lib/roles'
import { invalidateFeedCache } from '@/lib/feedStore'
import { normalizeDrafts, pollIdsInContent, preparePolls, savePostWithPolls, takeWritePrefill, type PollDraft } from '@/lib/polls'
import { clearPollAutosave, loadPollAutosave, savePollAutosave, type PollAutosave } from '@/lib/pollAutosave'

const AVAILABLE_TAGS = ['초급', '중급', '고급', '막고라', '클랜전', '제작 중심', '친목 중심'] as const;
const COMMUNITY_BOARDS = ['자유', '정보 공유', '일상', '사연', '글/소설', '질문', '그림', '영상'] as const;

interface DraftData {
  title: string
  content: string
  tags: string[]
  thumbnail_url: string | null
  is_preview_hidden: boolean
  updated_at: string
  polls?: PollDraft[]
}

function WriteContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const defaultFeed = searchParams?.get('feed') === 'clan' ? 'clan' : 'community'

  const [feedType, setFeedType] = useState<'clan' | 'community'>(defaultFeed)
  const [selectedBoard, setSelectedBoard] = useState<string>('')

  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [selectedTags, setSelectedTags] = useState<string[]>([])
  const [selectedThumbnail, setSelectedThumbnail] = useState<string | null>(null)
  const [isPreviewHidden, setIsPreviewHidden] = useState(false)
  const [editorKey, setEditorKey] = useState(0)

  // 글에 넣은 투표 + 만들기 창에서 입력 중인 투표
  const [polls, setPolls] = useState<PollDraft[]>([])
  const [pendingPoll, setPendingPoll] = useState<PollDraft | null>(null)
  // 지난번에 등록하지 않고 나간 투표 글 (이 기기에 자동 저장된 것)
  const [autosaved, setAutosaved] = useState<PollAutosave | null>(null)
  const autosaveRef = useRef<{ wrote: boolean; done: boolean; flush: (() => void) | null }>({ wrote: false, done: false, flush: null })

  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isSavingDraft, setIsSavingDraft] = useState(false)
  const [userId, setUserId] = useState<string | null>(null)
  const [userEmail, setUserEmail] = useState<string | null>(null)
  const [userNickname, setUserNickname] = useState<string>('')
  const [existingDraft, setExistingDraft] = useState<DraftData | null>(null)
  const [isFreezeModalOpen, setIsFreezeModalOpen] = useState(false)

  // 블랙리스트 전용 상태
  const [showBlacklistModal, setShowBlacklistModal] = useState(false)
  const [showAppealModal, setShowAppealModal] = useState(false)
  const [appealMessage, setAppealMessage] = useState('')
  const [sendingAppeal, setSendingAppeal] = useState(false)

  // 커스텀 직각 팝업 상태
  const [customPopup, setCustomPopup] = useState<{
    isOpen: boolean;
    title: string;
    message: string;
    type?: 'alert' | 'confirm';
    onConfirm: () => void;
    onCancel?: () => void;
  }>({ isOpen: false, title: '', message: '', onConfirm: () => {} })

  useEffect(() => {
    supabase.auth.getSession().then(async ({ data: { session } }) => {
      if (!session) {
        setCustomPopup({
          isOpen: true,
          title: '로그인 필요',
          message: '로그인이 필요한 기능입니다. 메인 피드로 이동합니다.',
          onConfirm: () => router.push('/')
        })
      } else {
        const uid = session.user.id
        setUserId(uid)
        setUserEmail(session.user.email || null)

        const { data: prof } = await supabase.from('profiles').select('nickname').eq('id', uid).maybeSingle()
        setUserNickname(prof?.nickname || '사용자')

        // 블랙리스트 등록 여부 확인
        const { data: blackRecord } = await supabase
          .from('blacklists')
          .select('user_id')
          .eq('user_id', uid)
          .maybeSingle()

        if (blackRecord) {
          setShowBlacklistModal(true)
          return
        }

        checkExistingDraft(uid)
        setAutosaved(loadPollAutosave(uid))

        // 투표 [복제] (만들기 창을 복사본으로 엶) / 결과 공유 [새 글로 쓰기] (결과 이미지를 넣은 본문)
        const prefill = takeWritePrefill()
        if (prefill) {
          if (prefill.feed) setFeedType(prefill.feed)
          if (prefill.html) setContent(prefill.html)
          if (prefill.poll) setPendingPoll(prefill.poll)
          setEditorKey((prev) => prev + 1)
        }
      }
    })
  }, [router])

  const checkExistingDraft = async (uid: string) => {
    const { data } = await supabase
      .from('post_drafts')
      .select('title, content, tags, thumbnail_url, is_preview_hidden, updated_at')
      .eq('user_id', uid)
      .maybeSingle()

    if (!data) return
    const draft = data as DraftData
    // 투표가 든 글일 때만 따로 조회 (투표 SQL 적용 전에도 임시보관이 그대로 동작하도록)
    if (pollIdsInContent(draft.content || '').length > 0) {
      const { data: extra } = await supabase.from('post_drafts').select('polls').eq('user_id', uid).maybeSingle()
      draft.polls = normalizeDrafts(extra?.polls)
    }
    setExistingDraft(draft)
  }

  // 투표가 든 글은 쓰는 동안 이 기기에 자동 저장 (새로고침하거나 나가도 이어 쓸 수 있게)
  useEffect(() => {
    const auto = autosaveRef.current
    if (!userId || auto.done) return
    if (pollIdsInContent(content).length === 0 && !pendingPoll) {
      // 이번에 저장해 둔 것이 있는데 투표를 모두 뺐으면 지움
      if (auto.wrote) clearPollAutosave()
      auto.wrote = false
      return
    }
    const write = () => {
      auto.flush = null
      if (auto.done) return
      auto.wrote = true
      savePollAutosave({
        userId,
        savedAt: new Date().toISOString(),
        feedType,
        board: selectedBoard,
        title,
        content,
        tags: selectedTags,
        thumbnail: selectedThumbnail,
        isPreviewHidden,
        polls,
        pendingPoll,
      })
    }
    auto.flush = write
    const timer = window.setTimeout(write, 500)
    return () => window.clearTimeout(timer)
  }, [userId, feedType, selectedBoard, title, content, selectedTags, selectedThumbnail, isPreviewHidden, polls, pendingPoll])

  // 화면을 나가는 순간 아직 저장하지 못한 마지막 입력까지 저장
  useEffect(() => {
    const auto = autosaveRef.current
    const flush = () => auto.flush?.()
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [])

  const handleResumeAutosave = () => {
    if (!autosaved) return
    setFeedType(autosaved.feedType)
    setSelectedBoard(autosaved.board)
    setTitle(autosaved.title)
    setContent(autosaved.content)
    setSelectedTags(autosaved.tags)
    setSelectedThumbnail(autosaved.thumbnail)
    setIsPreviewHidden(autosaved.isPreviewHidden)
    setPolls(autosaved.polls)
    setPendingPoll(autosaved.pendingPoll)
    setEditorKey((prev) => prev + 1)
    setAutosaved(null)
  }

  const handleDiscardAutosave = () => {
    setCustomPopup({
      isOpen: true,
      type: 'confirm',
      title: '자동 저장 삭제',
      message: '작성하던 투표 글을 삭제하시겠습니까?',
      onConfirm: () => {
        if (!autosaveRef.current.wrote) clearPollAutosave()
        setAutosaved(null)
        setCustomPopup((p) => ({ ...p, isOpen: false }))
      },
      onCancel: () => setCustomPopup((p) => ({ ...p, isOpen: false }))
    })
  }

  const handleSendAppeal = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!userId) return
    if (!appealMessage.trim()) {
      setCustomPopup({
        isOpen: true,
        title: '내용 입력',
        message: '이의제기 및 문의 내용을 작성해 주십시오.',
        onConfirm: () => setCustomPopup((p) => ({ ...p, isOpen: false }))
      })
      return
    }

    setSendingAppeal(true)

    const { data: existingAppeal } = await supabase
      .from('blacklist_appeals')
      .select('id')
      .eq('user_id', userId)
      .eq('status', 'pending')
      .maybeSingle()

    if (existingAppeal) {
      setSendingAppeal(false)
      setShowAppealModal(false)
      setCustomPopup({
        isOpen: true,
        title: '접수 안내',
        message: '이미 검토 대기 중인 이의제기가 존재합니다. 관리자 확인 후 통보됩니다.',
        onConfirm: () => {
          setCustomPopup((p) => ({ ...p, isOpen: false }))
          router.push('/')
        }
      })
      return
    }

    const { error } = await supabase.from('blacklist_appeals').insert({
      user_id: userId,
      user_nickname: userNickname,
      user_email: userEmail,
      message: appealMessage.trim(),
      status: 'pending'
    })

    setSendingAppeal(false)
    setShowAppealModal(false)

    if (error) {
      setCustomPopup({
        isOpen: true,
        title: '전송 실패',
        message: `전송 실패: ${error.message}`,
        onConfirm: () => setCustomPopup((p) => ({ ...p, isOpen: false }))
      })
    } else {
      setCustomPopup({
        isOpen: true,
        title: '전송 완료',
        message: '관리자에게 이의제기 및 문의가 안전하게 전달되었습니다. 관리자 검토 후 결과가 통보됩니다.',
        onConfirm: () => {
          setCustomPopup((p) => ({ ...p, isOpen: false }))
          router.push('/')
        }
      })
    }
  }

  // 이미지 src 및 비디오 첫 프레임 poster 동시 추출
  const detectedImages: string[] = Array.from(content.matchAll(/<img[^>]+src=['"]([^'"]+)['"]/gi)).map((m) => m[1]);
  const detectedPosters: string[] = Array.from(content.matchAll(/<video[^>]+poster=['"]([^'"]+)['"]/gi)).map((m) => m[1]);
  const allDetectedMedia = Array.from(new Set([...detectedImages, ...detectedPosters]));

  useEffect(() => {
    // 본문에서 대표 사진을 지웠다면 남은 첫 번째 사진으로 자동 교체 (지운 사진이 썸네일로 남던 문제 방지)
    if (selectedThumbnail && !allDetectedMedia.includes(selectedThumbnail)) {
      setSelectedThumbnail(allDetectedMedia[0] || null);
      return;
    }
    if (allDetectedMedia.length > 0 && !selectedThumbnail) {
      setSelectedThumbnail(allDetectedMedia[0]);
    }
  }, [content]);

  const handleSaveDraft = async () => {
    if (!userId) return
    if (!title.trim() && (!content.trim() || content === '<p></p>')) {
      setCustomPopup({
        isOpen: true,
        title: '임시보관 불가',
        message: '제목 또는 내용이 비어있어 보관할 수 없습니다.',
        onConfirm: () => setCustomPopup((p) => ({ ...p, isOpen: false }))
      })
      return
    }

    setIsSavingDraft(true)
    const nowIso = new Date().toISOString()
    const draftPolls = preparePolls(content, polls).polls
    const { error } = await supabase.from('post_drafts').upsert(
      {
        user_id: userId,
        title: title.trim(),
        content,
        tags: selectedTags,
        thumbnail_url: selectedThumbnail,
        is_preview_hidden: isPreviewHidden,
        updated_at: nowIso,
        ...(draftPolls.length > 0 ? { polls: draftPolls } : {}),
      },
      { onConflict: 'user_id' }
    )

    if (error) {
      setCustomPopup({
        isOpen: true,
        title: '보관 실패',
        message: error.message,
        onConfirm: () => setCustomPopup((p) => ({ ...p, isOpen: false }))
      })
    } else {
      setExistingDraft({
        title: title.trim(),
        content,
        tags: selectedTags,
        thumbnail_url: selectedThumbnail,
        is_preview_hidden: isPreviewHidden,
        updated_at: nowIso,
        polls: draftPolls,
      })
      setCustomPopup({
        isOpen: true,
        title: '임시보관 완료',
        message: '현재 작성 내용이 안전하게 임시보관되었습니다. (최대 1개 유지)',
        onConfirm: () => setCustomPopup((p) => ({ ...p, isOpen: false }))
      })
    }
    setIsSavingDraft(false)
  }

  const handleLoadDraftClick = () => {
    if (!existingDraft) return
    setTitle(existingDraft.title || '')
    setContent(existingDraft.content || '')
    setSelectedTags(existingDraft.tags || [])
    setSelectedThumbnail(existingDraft.thumbnail_url || null)
    setIsPreviewHidden(Boolean(existingDraft.is_preview_hidden))
    setPolls(existingDraft.polls || [])
    setPendingPoll(null)
    setEditorKey((prev) => prev + 1)
  }

  const handleDeleteDraft = () => {
    if (!userId) return
    setCustomPopup({
      isOpen: true,
      type: 'confirm',
      title: '임시글 삭제',
      message: '보관 중인 임시 게시글을 완전히 삭제하시겠습니까?',
      onConfirm: async () => {
        await supabase.from('post_drafts').delete().eq('user_id', userId)
        setExistingDraft(null)
        setCustomPopup((p) => ({ ...p, isOpen: false }))
      },
      onCancel: () => setCustomPopup((p) => ({ ...p, isOpen: false }))
    })
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!userId) return

    const isCreator = isCreatorEmail(userEmail)
    if (!isCreator) {
      const { data: noticeData } = await supabase.from('site_notices').select('is_frozen').eq('id', 1).maybeSingle()
      if (noticeData?.is_frozen) {
        setIsFreezeModalOpen(true)
        return
      }
    }

    if (feedType === 'community' && !selectedBoard) {
      setCustomPopup({
        isOpen: true,
        title: '게시판 선택 필요',
        message: '커뮤니티 게시판을 반드시 하나 선택해야 합니다.',
        onConfirm: () => setCustomPopup((p) => ({ ...p, isOpen: false }))
      })
      return
    }

    if (!title.trim()) {
      setCustomPopup({
        isOpen: true,
        title: '제목 입력',
        message: '게시글 제목을 입력해 주십시오.',
        onConfirm: () => setCustomPopup((p) => ({ ...p, isOpen: false }))
      })
      return
    }

    if (!content.trim() || content === '<p></p>') {
      setCustomPopup({
        isOpen: true,
        title: '내용 입력',
        message: '본문 내용을 작성해 주십시오.',
        onConfirm: () => setCustomPopup((p) => ({ ...p, isOpen: false }))
      })
      return
    }

    setIsSubmitting(true)
    const finalTitle = feedType === 'community' ? `[${selectedBoard}] ${title.trim()}` : title.trim()

    const prepared = preparePolls(content, polls)
    const newPost = {
      title: finalTitle,
      content: prepared.content,
      author_id: userId,
      feed_type: feedType,
      board_category: feedType === 'community' ? selectedBoard : null,
      tags: feedType === 'clan' ? selectedTags : [],
      thumbnail_url: selectedThumbnail || (allDetectedMedia.length > 0 ? detectedImages[0] : null),
      is_preview_hidden: isPreviewHidden,
    }

    let error: { message: string } | null
    if (prepared.polls.length > 0) {
      // 투표가 있으면 글과 투표를 한 번에 저장 (다시 눌러도 글은 하나만 올라감)
      const result = await savePostWithPolls(null, newPost, prepared.polls)
      error = result.ok ? null : result.error
    } else {
      error = (await supabase.from('posts').insert([newPost])).error
    }

    if (error) {
      setCustomPopup({
        isOpen: true,
        title: '등록 실패',
        message: error.message,
        onConfirm: () => setCustomPopup((p) => ({ ...p, isOpen: false }))
      })
      setIsSubmitting(false)
    } else {
      autosaveRef.current.done = true
      if (autosaveRef.current.wrote) clearPollAutosave()
      await supabase.from('post_drafts').delete().eq('user_id', userId)
      // 새 글이 바로 보이도록 해당 피드 목록 캐시 비우기
      invalidateFeedCache(feedType)
      router.push(feedType === 'community' ? '/community' : '/clan')
    }
  }

  return (
    <div className="max-w-4xl mx-auto px-4 py-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-6">
        <Link
          href={feedType === 'community' ? '/community' : '/clan'}
          className="flex items-center gap-1.5 text-sm text-zinc-500 dark:text-zinc-400 hover:text-zinc-700 dark:hover:text-white transition"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>피드로 돌아가기</span>
        </Link>

        <div className="flex items-center bg-zinc-100 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-1 rounded-none text-xs font-bold">
          <button
            type="button"
            onClick={() => setFeedType('community')}
            className={`px-3 py-1.5 rounded-none transition ${feedType === 'community' ? 'bg-blue-600 text-white' : 'text-zinc-500 dark:text-zinc-400'}`}
          >
            커뮤니티 피드
          </button>
          <button
            type="button"
            onClick={() => setFeedType('clan')}
            className={`px-3 py-1.5 rounded-none transition ${feedType === 'clan' ? 'bg-emerald-600 text-white' : 'text-zinc-500 dark:text-zinc-400'}`}
          >
            클랜 피드
          </button>
        </div>
      </div>

      {existingDraft && (
        <div className="flex items-center justify-between gap-2 p-3.5 mb-5 rounded-none bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-300 dark:border-emerald-800/60 text-xs">
          <div className="flex items-center gap-2 text-emerald-700 dark:text-emerald-300 min-w-0">
            <Clock className="w-4 h-4 shrink-0 text-emerald-500 dark:text-emerald-400" />
            <span>임시보관된 글이 있습니다 ({new Date(existingDraft.updated_at).toLocaleString()})</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleLoadDraftClick}
              className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-white font-bold transition rounded-none"
            >
              불러오기
            </button>
            <button
              type="button"
              onClick={handleDeleteDraft}
              className="p-1 text-zinc-500 dark:text-zinc-400 hover:text-red-400 transition"
              title="임시보관 삭제"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {autosaved && (
        <div className="flex items-center justify-between gap-2 p-3.5 mb-5 rounded-none bg-blue-50 dark:bg-blue-950/30 border border-blue-300 dark:border-blue-800/60 text-xs">
          <div className="flex items-center gap-2 text-blue-700 dark:text-blue-300 min-w-0">
            <Clock className="w-4 h-4 shrink-0" />
            <span>작성하던 투표 글이 있습니다 ({new Date(autosaved.savedAt).toLocaleString()})</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleResumeAutosave}
              className="px-2.5 py-1 bg-blue-600 hover:bg-blue-500 text-white font-bold transition rounded-none"
            >
              이어쓰기
            </button>
            <button
              type="button"
              onClick={handleDiscardAutosave}
              className="p-1 text-zinc-500 dark:text-zinc-400 hover:text-red-400 transition"
              title="자동 저장 삭제"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-5">
        {feedType === 'community' ? (
          <div className="p-3.5 bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800 rounded-none space-y-2">
            <label className="block text-xs font-bold text-blue-600 dark:text-blue-400">
              * 게시판 선택 (필수 1개 선택)
            </label>
            <div className="flex flex-wrap gap-1.5">
              {COMMUNITY_BOARDS.map((board) => {
                const isSelected = selectedBoard === board;
                return (
                  <button
                    key={board}
                    type="button"
                    onClick={() => setSelectedBoard(board)}
                    className={`px-3 py-1.5 text-xs font-bold rounded-none border transition ${
                      isSelected
                        ? 'bg-blue-600 border-blue-600 text-white shadow-sm'
                        : 'bg-white dark:bg-zinc-800/80 border-zinc-300 dark:border-zinc-700/80 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-700'
                    }`}
                  >
                    <span>{board}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="p-3.5 bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800 rounded-none space-y-2">
            <label className="block text-xs font-bold text-emerald-600 dark:text-emerald-400">
              클랜 해시태그 선택
            </label>
            <div className="flex flex-wrap gap-1.5">
              {AVAILABLE_TAGS.map((tag) => {
                const isSelected = selectedTags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => {
                      if (isSelected) {
                        setSelectedTags((prev) => prev.filter((t) => t !== tag));
                      } else {
                        setSelectedTags((prev) => [...prev, tag]);
                      }
                    }}
                    className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-none text-xs font-semibold border ${
                      isSelected
                        ? 'bg-emerald-600 border-emerald-600 text-white'
                        : 'bg-white dark:bg-zinc-800 border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300'
                    }`}
                  >
                    <span>#{tag}</span>
                    {isSelected && <Check className="w-3.5 h-3.5" />}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div>
          <input
            type="text"
            placeholder={feedType === 'community' ? "게시글 제목 (말머리는 자동 추가됩니다)" : "클랜 게시글 제목을 입력하세요"}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="w-full px-4 py-3 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-none text-lg font-medium text-zinc-900 dark:text-white placeholder-zinc-400 dark:placeholder-zinc-500 focus:outline-none focus:border-emerald-500"
          />
        </div>

        {allDetectedMedia.length > 0 && (
          <div className="p-3.5 bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800 rounded-none space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                미리보기 썸네일 설정
              </span>
              <label className="inline-flex items-center gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={isPreviewHidden}
                  onChange={(e) => setIsPreviewHidden(e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-9 h-5 shrink-0 bg-zinc-300 dark:bg-zinc-700 rounded-full peer peer-checked:after:translate-x-4 peer-checked:bg-emerald-600 relative after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:w-4 after:h-4 after:bg-white after:rounded-full after:shadow after:transition-transform"></div>
                <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300 flex items-center gap-1">
                  <EyeOff className="w-3.5 h-3.5" />
                  미리보기 가리기
                </span>
              </label>
            </div>

            <div className="flex items-center gap-2.5 overflow-x-auto pb-1">
              {allDetectedMedia.map((src, idx) => {
                const isMain = selectedThumbnail === src && !isPreviewHidden;
                return (
                  <div
                    key={idx}
                    onClick={() => !isPreviewHidden && setSelectedThumbnail(src)}
                    className={`relative shrink-0 w-20 h-20 rounded-none overflow-hidden border-2 cursor-pointer ${
                      isMain ? 'border-emerald-500 ring-2 ring-emerald-500/30' : 'border-zinc-300 dark:border-zinc-700'
                    }`}
                  >
                    <img src={src} alt="사진" loading="lazy" decoding="async" className="w-full h-full object-cover" />
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <Editor
          key={editorKey}
          content={content}
          onChange={setContent}
          polls={polls}
          onPollsChange={setPolls}
          pendingPoll={pendingPoll}
          onPendingPollChange={setPendingPoll}
        />

        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={handleSaveDraft}
            disabled={isSavingDraft}
            className="px-5 py-2.5 bg-zinc-100 hover:bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700 dark:text-zinc-200 font-medium rounded-none border border-zinc-300 dark:border-zinc-700 transition disabled:opacity-50 text-sm flex items-center gap-1.5"
          >
            <Save className="w-4 h-4" />
            <span>임시보관</span>
          </button>
          <button
            type="submit"
            disabled={isSubmitting}
            className={`flex items-center gap-2 px-6 py-2.5 font-bold rounded-none text-white text-sm transition disabled:opacity-50 ${
              feedType === 'community' ? 'bg-blue-600 hover:bg-blue-500' : 'bg-emerald-600 hover:bg-emerald-500'
            }`}
          >
            <Send className="w-4 h-4" />
            <span>{isSubmitting ? '등록 중...' : '게시글 등록'}</span>
          </button>
        </div>
      </form>

      {/* 블랙리스트 제재 전용 팝업 (사유 노출 없이 깔끔한 안내문) */}
      {showBlacklistModal && (
        <div
          className="fixed inset-0 z-[10000] flex items-center justify-center p-4 bg-black/90 backdrop-blur-md animate-in fade-in duration-150"
          onClick={() => router.push('/')}
        >
          <div
            className="w-full max-w-sm bg-white text-zinc-900 border-2 border-zinc-900 dark:bg-black dark:text-white dark:border-white rounded-none p-6 shadow-2xl space-y-5 text-center animate-in zoom-in-95 duration-150"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex justify-center">
              <div className="p-3 bg-zinc-900 text-white dark:bg-white dark:text-black rounded-none">
                <ShieldAlert className="w-7 h-7" />
              </div>
            </div>

            <div className="space-y-2">
              <h3 className="text-base font-black tracking-wide text-zinc-900 dark:text-white">
                게시글 작성 제한 안내
              </h3>
              <p className="text-xs text-zinc-700 dark:text-zinc-300 leading-relaxed font-semibold">
                귀하는 커뮤니티 이용 규정 위반으로 인해 블랙리스트로 등록되어 있어 게시글 작성이 영구히 금지되었습니다.
              </p>
            </div>

            <div className="flex items-center justify-center gap-3 pt-2">
              <button
                type="button"
                onClick={() => {
                  setShowBlacklistModal(false)
                  setShowAppealModal(true)
                }}
                className="px-4 py-2 text-xs font-bold rounded-none border border-zinc-900 text-zinc-900 hover:bg-zinc-100 dark:border-white dark:text-white dark:hover:bg-zinc-900 transition flex items-center gap-1.5"
              >
                <Mail className="w-3.5 h-3.5" />
                <span>이의제기 및 문의</span>
              </button>
              <button
                type="button"
                onClick={() => router.push('/')}
                className="px-5 py-2 text-xs font-black rounded-none bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-white dark:text-black dark:hover:bg-zinc-200 transition"
              >
                확인
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 블랙리스트 이의제기 및 문의 작성 창 */}
      {showAppealModal && (
        <div
          className="fixed inset-0 z-[10010] flex items-center justify-center p-4 bg-black/90 backdrop-blur-md animate-in fade-in duration-150"
          onClick={() => {
            setShowAppealModal(false)
            router.push('/')
          }}
        >
          <div
            className="w-full max-w-md bg-white text-zinc-900 border-2 border-zinc-900 dark:bg-black dark:text-white dark:border-white rounded-none p-6 shadow-2xl space-y-4 animate-in zoom-in-95 duration-150"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-zinc-300 dark:border-zinc-800 pb-3">
              <div className="flex items-center gap-2">
                <Mail className="w-4 h-4 text-zinc-900 dark:text-white" />
                <h3 className="text-sm font-black text-zinc-900 dark:text-white">이의제기 및 문의 작성</h3>
              </div>
            </div>

            <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
              관리진(사이트 제작자, 최고 관리자)에게 소명 내용 및 문의를 전달합니다. (해제 전까지 1회만 전송 가능)
            </p>

            <form onSubmit={handleSendAppeal} className="space-y-4">
              <textarea
                value={appealMessage}
                onChange={(e) => setAppealMessage(e.target.value)}
                placeholder="상세 문의 및 소명 내용을 입력하세요"
                rows={5}
                className="w-full p-3 text-xs bg-white border border-zinc-300 text-zinc-900 focus:border-zinc-900 dark:bg-zinc-950 dark:border-zinc-700 dark:text-white dark:focus:border-white rounded-none focus:outline-none"
              />

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-200 dark:border-zinc-900">
                <button
                  type="button"
                  onClick={() => {
                    setShowAppealModal(false)
                    router.push('/')
                  }}
                  disabled={sendingAppeal}
                  className="px-4 py-2 text-xs font-bold rounded-none border border-zinc-400 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-600 dark:text-zinc-300 dark:hover:bg-zinc-900 transition"
                >
                  취소
                </button>
                <button
                  type="submit"
                  disabled={sendingAppeal}
                  className="px-5 py-2 text-xs font-black rounded-none bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-white dark:text-black dark:hover:bg-zinc-200 transition disabled:opacity-40"
                >
                  {sendingAppeal ? '전송 중...' : '전송'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <FreezeModal
        isOpen={isFreezeModalOpen}
        onClose={() => setIsFreezeModalOpen(false)}
        actionText="게시글 작성을"
      />

      <CustomPopup
        isOpen={customPopup.isOpen}
        type={customPopup.type}
        title={customPopup.title}
        message={customPopup.message}
        onConfirm={customPopup.onConfirm}
        onCancel={customPopup.onCancel}
      />
    </div>
  )
}

export default function WritePage() {
  return (
    <Suspense fallback={<div className="py-20 text-center text-zinc-500 dark:text-zinc-400">작성 에디터를 불러오는 중...</div>}>
      <WriteContent />
    </Suspense>
  )
}
