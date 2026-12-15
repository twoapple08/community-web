'use client'

// 투표 2차 도구: 결과 공유(이미지 저장·새 글로 쓰기), 복제, 엑셀 저장
// 투표 카드와 마이 프로필 > 투표 관리에서 같이 씀

import { useEffect, useState } from 'react'
import { Download, Loader2, PenSquare } from 'lucide-react'
import { uploadMedia } from '@/lib/mediaUpload'
import { openExternal } from '@/lib/appBridge'
import { clonePoll, currentPostLocation, fetchPollExport, setWritePrefill, type PollDraft, type PollView } from '@/lib/polls'
import {
  buildPollCsv,
  canDownloadFiles,
  downloadBlob,
  pollCsvFileName,
  pollImageFileName,
  renderPollResultImage,
} from '@/lib/pollShare'
import { PollDialog } from './PollPopups'

type Navigate = (path: string) => void

const APP_DOWNLOAD_MESSAGE = '앱에서는 파일을 저장할 수 없습니다. 브라우저에서 이 글을 열어 저장해 주세요.'

/** 복제: 글쓰기 화면을 열고 만들기 창에 복사본을 띄움. 실패하면 오류 문구 */
export const openPollClone = (poll: PollDraft, navigate: Navigate, feed?: 'community' | 'clan' | null): string | null => {
  const target = feed ?? currentPostLocation()?.feed
  if (!setWritePrefill({ poll: clonePoll(poll), ...(target && { feed: target }) })) {
    return '이 브라우저에서는 복제할 수 없습니다. (저장 공간을 쓸 수 없음)'
  }
  navigate(target ? `/write?feed=${target}` : '/write')
  return null
}

export type ExportResult = { ok: true } | { ok: false; message: string; needBrowser?: boolean }

/** 엑셀(CSV) 저장 */
export const exportPollCsv = async (pollId: string): Promise<ExportResult> => {
  if (!canDownloadFiles()) return { ok: false, message: APP_DOWNLOAD_MESSAGE, needBrowser: true }
  const result = await fetchPollExport(pollId)
  if (!result.ok) return { ok: false, message: result.error.message }
  const csv = buildPollCsv(result.data)
  downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), pollCsvFileName(result.data))
  return { ok: true }
}

/** 앱 안에서 파일을 못 받을 때: 이 글을 기기 브라우저로 열기 */
export const openInBrowser = (postUrl?: string | null) => {
  void openExternal(postUrl || currentPostLocation()?.url || window.location.href)
}

// ---------------------------------------------------------------------
// 결과 공유 창
// ---------------------------------------------------------------------
export function PollSharePopup({ poll, title, isLoggedIn, postUrl, feed, navigate, onClose }: {
  poll: PollView
  /** 글 제목 (모르면 null → 이미지에 넣지 않음) */
  title: string | null
  isLoggedIn: boolean
  /** 새 글에 넣을 원본 글 주소 */
  postUrl?: string | null
  feed?: 'community' | 'clan' | null
  navigate: Navigate
  onClose: () => void
}) {
  // 창을 연 순간의 결과로 만듦 (10초마다 새로 받아도 다시 그리지 않음)
  const [snapshot] = useState(poll)
  const [image, setImage] = useState<{ blob: Blob; url: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'write' | null>(null)
  const [needBrowser, setNeedBrowser] = useState(false)

  useEffect(() => {
    let cancelled = false
    let url: string | null = null
    renderPollResultImage(snapshot, title)
      .then((blob) => {
        if (cancelled) return
        url = URL.createObjectURL(blob)
        setImage({ blob, url })
      })
      .catch(() => {
        if (!cancelled) setError('결과 이미지를 만들지 못했습니다.')
      })
    return () => {
      cancelled = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [snapshot, title])

  const save = () => {
    if (!image) return
    if (!canDownloadFiles()) {
      setNeedBrowser(true)
      return
    }
    downloadBlob(image.blob, pollImageFileName(title))
  }

  const writePost = async () => {
    if (!image || busy) return
    setBusy('write')
    setError(null)
    const url = await uploadMedia('posts', `poll-result-${Date.now()}.png`, image.blob, { contentType: 'image/png', prefix: 'poll-' }).catch(() => null)
    if (!url) {
      setBusy(null)
      setError('이미지를 올리지 못했습니다. 연결을 확인하고 다시 시도해 주세요.')
      return
    }
    const source = postUrl ?? currentPostLocation()?.url ?? null
    const html = `<p><img src="${url}"></p>${source ? `<p>원본 글: <a href="${source}">${source}</a></p>` : ''}<p></p>`
    const target = feed ?? currentPostLocation()?.feed
    if (!setWritePrefill({ html, ...(target && { feed: target }) })) {
      setBusy(null)
      setError('이 브라우저에서는 새 글로 넘길 수 없습니다. 이미지를 저장한 뒤 글에 직접 넣어 주세요.')
      return
    }
    navigate(target ? `/write?feed=${target}` : '/write')
  }

  const buttonClass = 'min-h-11 px-4 py-2 text-xs font-bold border inline-flex items-center justify-center gap-1.5 disabled:opacity-50'

  return (
    <PollDialog title="결과 공유" onClose={onClose}>
      <div className="space-y-4 text-xs">
        <div className="border border-zinc-300 dark:border-zinc-700 bg-zinc-100 dark:bg-zinc-900 min-h-40 flex items-center justify-center">
          {image ? (
            <img src={image.url} alt="투표 결과 이미지" className="w-full h-auto" />
          ) : error ? null : (
            <Loader2 className="w-6 h-6 animate-spin text-zinc-500 dark:text-zinc-400" />
          )}
        </div>
        <p className="text-zinc-500 dark:text-zinc-400">질문, 선택지별 결과, 참여 인원이 들어갑니다. 선택지 사진은 넣지 않습니다.</p>
        {error && <p className="font-semibold text-red-600 dark:text-red-400">{error}</p>}
        {needBrowser && (
          <div className="p-3 border border-amber-500 bg-amber-50 dark:bg-amber-950/30 space-y-2">
            <p className="font-semibold text-amber-800 dark:text-amber-200">{APP_DOWNLOAD_MESSAGE}</p>
            <button type="button" onClick={() => openInBrowser(postUrl)} className={`${buttonClass} border-amber-600`}>
              브라우저로 열기
            </button>
          </div>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={save} disabled={!image} className={`${buttonClass} border-zinc-400 dark:border-zinc-600`}>
            <Download className="w-4 h-4" /> 이미지 저장
          </button>
          {isLoggedIn && (
            <button
              type="button"
              onClick={() => void writePost()}
              disabled={!image || busy !== null}
              className={`${buttonClass} border-zinc-900 dark:border-white bg-zinc-900 text-white dark:bg-white dark:text-black`}
            >
              {busy === 'write' ? <Loader2 className="w-4 h-4 animate-spin" /> : <PenSquare className="w-4 h-4" />}
              {busy === 'write' ? '올리는 중...' : '새 글로 쓰기'}
            </button>
          )}
        </div>
      </div>
    </PollDialog>
  )
}
