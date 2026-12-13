'use client'

// 투표 선택지 사진: 1:1 정사각형으로 크게 보여 주고 옆으로 넘겨 봄. 누르면 원본을 크게 (좌우로 넘기기 가능)

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, Maximize2, Minimize2, X } from 'lucide-react'
import type { PollPhotoSize } from '@/lib/polls'

const SIZE_CLASS: Record<PollPhotoSize, string> = {
  small: 'w-[180px] @lg:w-[200px]',
  medium: 'w-[260px] @lg:w-[300px]',
  large: 'w-full max-w-[480px]',
}

/** 가로로 넘기는 칸에서 지금 보이는 번호 */
const indexOfScroll = (el: HTMLElement) => (el.clientWidth ? Math.round(el.scrollLeft / el.clientWidth) : 0)

interface PollPhotosProps {
  images: string[]
  /** 사진별 설명 (사진 주소 → 글) */
  captions?: Record<string, string>
  size: PollPhotoSize
  label: string
}

export default function PollPhotos({ images, captions = {}, size, label }: PollPhotosProps) {
  const trackRef = useRef<HTMLDivElement>(null)
  const [index, setIndex] = useState(0)
  const [openAt, setOpenAt] = useState<number | null>(null)
  if (images.length === 0) return null

  const move = (next: number) => {
    const el = trackRef.current
    el?.scrollTo({ left: el.clientWidth * next, behavior: 'smooth' })
  }

  return (
    <div className={`mx-auto max-w-full ${SIZE_CLASS[size]}`}>
      <div className="relative">
        <div
          ref={trackRef}
          onScroll={(e) => setIndex(indexOfScroll(e.currentTarget))}
          className="flex aspect-square overflow-x-auto overscroll-x-contain snap-x snap-mandatory [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {images.map((src, i) => (
            <button
              key={`${i}-${src}`}
              type="button"
              onClick={() => setOpenAt(i)}
              aria-label={`${label} 사진 ${i + 1} 크게 보기`}
              className="relative w-full h-full shrink-0 snap-center snap-always bg-current/5"
            >
              <img src={src} alt={`${label} 사진 ${i + 1}`} loading="lazy" decoding="async" className="block w-full h-full object-cover !my-0 !rounded-none" />
            </button>
          ))}
        </div>

        {images.length > 1 && (
          <>
            <span className="absolute top-2 right-2 px-2 py-0.5 text-[11px] font-bold bg-black/65 text-white pointer-events-none">
              {index + 1}/{images.length}
            </span>
            {index > 0 && (
              <button type="button" onClick={() => move(index - 1)} aria-label="이전 사진" className="absolute left-1.5 top-1/2 -translate-y-1/2 p-2 bg-black/55 hover:bg-black/75 text-white">
                <ChevronLeft className="w-4 h-4" />
              </button>
            )}
            {index < images.length - 1 && (
              <button type="button" onClick={() => move(index + 1)} aria-label="다음 사진" className="absolute right-1.5 top-1/2 -translate-y-1/2 p-2 bg-black/55 hover:bg-black/75 text-white">
                <ChevronRight className="w-4 h-4" />
              </button>
            )}
          </>
        )}
      </div>

      {/* 설명을 한 칸에 겹쳐 두고 지금 사진 것만 보임 → 사진을 넘겨도 아래 내용이 들썩이지 않음 */}
      {images.some((src) => captions[src]) && (
        <div className="grid mt-1.5">
          {images.map((src, i) => (
            <p
              key={`${i}-${src}`}
              aria-hidden={i !== index}
              className={`[grid-area:1/1] !mb-0 !text-xs !min-h-0 leading-relaxed text-center break-words whitespace-pre-line line-clamp-3 ${i === index ? '' : 'invisible'}`}
            >
              {captions[src]}
            </p>
          ))}
        </div>
      )}

      {openAt !== null && <PhotoViewer images={images} captions={captions} start={openAt} label={label} onClose={() => setOpenAt(null)} />}
    </div>
  )
}

interface PhotoViewerProps {
  images: string[]
  captions: Record<string, string>
  start: number
  label: string
  onClose: () => void
}

function PhotoViewer({ images, captions, start, label, onClose }: PhotoViewerProps) {
  const trackRef = useRef<HTMLDivElement>(null)
  const [index, setIndex] = useState(start)
  // 화면보다 큰 사진을 실제 크기로 보고 끌어서 둘러보기
  const [actualSize, setActualSize] = useState(false)

  const move = (next: number, behavior: ScrollBehavior = 'smooth') => {
    const el = trackRef.current
    if (!el || next < 0 || next >= images.length) return
    el.scrollTo({ left: el.clientWidth * next, behavior })
  }

  useEffect(() => {
    const el = trackRef.current
    if (el) el.scrollLeft = el.clientWidth * start
  }, [start])

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      else if (e.key === 'ArrowLeft') move(index - 1)
      else if (e.key === 'ArrowRight') move(index + 1)
      else return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', handleKey, true)
    return () => window.removeEventListener('keydown', handleKey, true)
  })

  const toolClass = 'p-2.5 bg-black/60 hover:bg-black/80 text-white'

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={`${label} 사진`} className="fixed inset-0 z-[11800] bg-black/95" onClick={(e) => e.stopPropagation()}>
      <div
        ref={trackRef}
        onScroll={(e) => setIndex(indexOfScroll(e.currentTarget))}
        className="flex w-full h-full overflow-x-auto overscroll-contain snap-x snap-mandatory [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {images.map((src, i) => (
          <div
            key={`${i}-${src}`}
            className="w-full h-full shrink-0 snap-center snap-always flex items-center justify-center"
            onClick={(e) => {
              if (e.target === e.currentTarget) onClose()
            }}
          >
            <img src={src} alt={`${label} 사진 ${i + 1}`} loading={Math.abs(i - index) <= 1 ? 'eager' : 'lazy'} className="max-w-full max-h-full object-contain" />
          </div>
        ))}
      </div>

      {!actualSize && captions[images[index]] && (
        <p className="absolute bottom-0 inset-x-0 max-h-[30%] overflow-y-auto px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] bg-black/75 text-white text-sm leading-relaxed text-center break-words whitespace-pre-line">
          {captions[images[index]]}
        </p>
      )}

      {actualSize && (
        <div className="absolute inset-0 overflow-auto overscroll-contain bg-black flex">
          <img src={images[index]} alt={`${label} 사진 ${index + 1} 실제 크기`} className="max-w-none m-auto" />
        </div>
      )}

      <div className="absolute top-3 inset-x-3 flex items-center justify-between pointer-events-none">
        <span className="px-3 py-1.5 text-sm font-bold bg-black/60 text-white">
          {index + 1}/{images.length}
        </span>
        <div className="flex gap-2 pointer-events-auto">
          <button type="button" onClick={() => setActualSize((v) => !v)} className={`${toolClass} flex items-center gap-1.5 text-xs font-bold`}>
            {actualSize ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
            <span>{actualSize ? '화면에 맞추기' : '원본 크기'}</span>
          </button>
          <button type="button" onClick={onClose} aria-label="닫기" className={toolClass}>
            <X className="w-5 h-5" />
          </button>
        </div>
      </div>

      {!actualSize && index > 0 && (
        <button type="button" onClick={() => move(index - 1)} aria-label="이전 사진" className={`${toolClass} absolute left-3 top-1/2 -translate-y-1/2`}>
          <ChevronLeft className="w-6 h-6" />
        </button>
      )}
      {!actualSize && index < images.length - 1 && (
        <button type="button" onClick={() => move(index + 1)} aria-label="다음 사진" className={`${toolClass} absolute right-3 top-1/2 -translate-y-1/2`}>
          <ChevronRight className="w-6 h-6" />
        </button>
      )}
    </div>,
    document.body
  )
}
