// 투표 결과 내보내기 (투표 2차)
// - 엑셀 저장: CSV (UTF-8 BOM → 엑셀에서 한글이 깨지지 않음). 익명 투표는 집계만 (서버가 누가 골랐는지 보내지 않음)
// - 결과 이미지: 질문, 선택지별 막대, 참여 인원 (선택지 사진은 넣지 않음)

import { getAppPlatform } from '@/lib/appBridge'
import { extractPlainText } from '@/lib/htmlText'
import { formatPollTime, type PollCount, type PollExport, type PollOption, type PollQuestion, type PollView } from '@/lib/polls'

const DEFAULT_BAR = { normal: '#2563eb', event: '#d97706' }

/** 선택지 이름 (글이 없으면 "2번 사진") */
export const optionLabel = (o: PollOption, index: number): string =>
  extractPlainText(o.html) || `${index + 1}번 ${o.images.length > 0 ? '사진' : '선택지'}`

const votesOf = (count: PollCount | undefined) => (count?.m ?? 0) + (count?.g ?? 0)

// ---------------------------------------------------------------------
// 파일 저장
// ---------------------------------------------------------------------

/** 안드로이드 앱 안에서는 파일 내려받기가 되지 않음 → 화면에서 브라우저로 열도록 안내 */
export const canDownloadFiles = (): boolean => getAppPlatform() !== 'android'

export const downloadBlob = (blob: Blob, fileName: string) => {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 60 * 1000)
}

const stamp = (date = new Date()) => {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`
}

/** 파일 이름에 쓸 수 없는 글자를 빼고 짧게 */
const safeName = (text: string) =>
  text
    .replace(/^\[[^\]]*\]\s*/, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 30) || '투표'

// ---------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------

/** 엑셀이 수식으로 실행하지 않도록 =, +, -, @ 등으로 시작하는 글 앞에 ' 를 붙임 */
const csvCell = (value: string | number): string => {
  if (typeof value === 'number') return String(value)
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
  return `"${text.replace(/"/g, '""')}"`
}

const csvRow = (cells: (string | number)[]) => cells.map(csvCell).join(',')

const timeText = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('ko-KR') : '')

export const buildPollCsv = (data: PollExport): string => {
  const { poll } = data
  const participants = data.members + data.guests
  const isEvent = poll.kind === 'event'
  const rows: string[] = []

  rows.push(csvRow(['글 제목', data.post.title]))
  rows.push(csvRow(['종류', isEvent ? '이벤트 투표' : poll.multiple ? '일반 투표 (복수 선택)' : '일반 투표']))
  rows.push(
    csvRow([
      '상태',
      poll.closed
        ? `마감됨 (${timeText(poll.closed_at ?? poll.closes_at)})`
        : poll.closes_at
          ? `진행 중 (${timeText(poll.closes_at)} 마감)`
          : '진행 중 (마감 시간 없음)',
    ])
  )
  rows.push(csvRow(['참여', `${participants}명 (회원 ${data.members}명, 비로그인 ${data.guests}명)`]))
  rows.push(csvRow(['공개', poll.anonymous ? '익명 투표 (누가 골랐는지는 저장되지 않아 집계만 있습니다)' : '공개 투표']))
  rows.push(csvRow(['내려받은 시각', timeText(data.exported_at || new Date().toISOString())]))
  rows.push('')

  rows.push(csvRow(['문항', '질문', '선택지', '표', '비율(%)', '회원 표', '비로그인 표', '바꾼 표(편집됨)']))
  poll.questions.forEach((q, qi) => {
    const question = extractPlainText(q.html)
    q.options.forEach((o, oi) => {
      const c = data.counts[o.id]
      const votes = votesOf(c)
      const percent = participants > 0 ? Math.round((votes / participants) * 1000) / 10 : 0
      rows.push(csvRow([qi + 1, question, optionLabel(o, oi), votes, percent, c?.m ?? 0, c?.g ?? 0, c?.e ?? 0]))
    })
  })

  if (data.ballots) {
    rows.push('')
    rows.push(
      csvRow([
        '번호',
        '참여자',
        '구분',
        ...poll.questions.map((q, i) => (isEvent ? `${i + 1}. ${extractPlainText(q.html)}` : extractPlainText(q.html))),
        '편집됨',
        '처음 투표한 시각',
        '마지막으로 바꾼 시각',
      ])
    )
    let guestNo = 0
    data.ballots.forEach((b, i) => {
      const who = b.state === 'guest' ? `비로그인 ${++guestNo}` : b.state === 'withdrawn' ? '탈퇴한 회원' : b.nickname || '이름 없음'
      const kind = b.state === 'guest' ? '비로그인' : b.state === 'withdrawn' ? '탈퇴' : '회원'
      const picks = poll.questions.map((q: PollQuestion) =>
        q.options
          .map((o, oi) => ((b.answers[q.id] ?? []).includes(o.id) ? optionLabel(o, oi) : null))
          .filter(Boolean)
          .join(' / ')
      )
      const changed = b.updated_at && b.updated_at !== b.created_at
      rows.push(csvRow([i + 1, who, kind, ...picks, b.edited.length > 0 ? '예' : '', timeText(b.created_at), changed ? timeText(b.updated_at) : '']))
    })
  }

  // 엑셀이 UTF-8 로 알아보도록 BOM, 줄바꿈은 CRLF
  return `﻿${rows.join('\r\n')}\r\n`
}

export const pollCsvFileName = (data: PollExport) => `투표결과_${safeName(data.post.title)}_${stamp()}.csv`

// ---------------------------------------------------------------------
// 결과 이미지
// ---------------------------------------------------------------------
const IMAGE_WIDTH = 1080
const PAD = 64

/** 화면 폭에 맞게 줄바꿈 (한글은 글자 단위, 영어는 가능하면 단어 단위) */
const wrapText = (ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines = 4): string[] => {
  const lines: string[] = []
  let line = ''
  for (const ch of Array.from(text.replace(/\s+/g, ' ').trim())) {
    const next = line + ch
    if (ctx.measureText(next).width <= maxWidth || line === '') {
      line = next
      continue
    }
    // 영어 단어 중간이면 단어 앞에서 줄바꿈
    const cut = /[A-Za-z0-9]$/.test(line) && /[A-Za-z0-9]/.test(ch) ? line.lastIndexOf(' ') : -1
    if (cut > 0) {
      lines.push(line.slice(0, cut))
      line = line.slice(cut + 1) + ch
    } else {
      lines.push(line)
      line = ch === ' ' ? '' : ch
    }
  }
  if (line) lines.push(line)
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines)
    kept[maxLines - 1] = `${kept[maxLines - 1].slice(0, -1)}…`
    return kept
  }
  return lines
}

const roundRect = (ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) => {
  const radius = Math.min(r, h / 2, w / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

/** 결과 이미지를 그림. draw = false 면 높이만 잼 */
const layout = (ctx: CanvasRenderingContext2D, poll: PollView, title: string | null, font: string, draw: boolean): number => {
  const inner = IMAGE_WIDTH - PAD * 2
  const bar = poll.style.bar ?? DEFAULT_BAR[poll.kind]
  const participants = poll.members + poll.guests
  const ink = '#18181b'
  const muted = '#71717a'
  let y = PAD

  const text = (value: string, x: number, size: number, weight: number, color: string, align: CanvasTextAlign = 'left') => {
    if (!draw) return
    ctx.font = `${weight} ${size}px ${font}`
    ctx.fillStyle = color
    ctx.textAlign = align
    ctx.fillText(value, x, y)
  }
  const lines = (value: string, size: number, weight: number, color: string, width = inner, gap = 1.35, maxLines = 4) => {
    ctx.font = `${weight} ${size}px ${font}`
    for (const line of wrapText(ctx, value, width, maxLines)) {
      y += size
      text(line, PAD, size, weight, color)
      y += size * (gap - 1)
    }
  }

  ctx.textBaseline = 'alphabetic'

  // 머리: [투표] 마감됨 · 시각
  const badge = poll.kind === 'event' ? '이벤트 결과' : '투표 결과'
  ctx.font = `900 30px ${font}`
  const badgeWidth = ctx.measureText(badge).width + 36
  if (draw) {
    ctx.fillStyle = DEFAULT_BAR[poll.kind]
    roundRect(ctx, PAD, y, badgeWidth, 52, 8)
    ctx.fill()
  }
  y += 37
  text(badge, PAD + 18, 30, 900, '#ffffff')
  const status = poll.closed
    ? `마감됨${poll.closed_at || poll.closes_at ? ` · ${formatPollTime((poll.closed_at || poll.closes_at) as string)}` : ''}`
    : `진행 중 · ${formatPollTime(new Date().toISOString())} 기준`
  ctx.font = `700 28px ${font}`
  text(status, PAD + badgeWidth + 20, 28, 700, muted)
  y += 15 + 28

  if (title) lines(title.replace(/^\[[^\]]*\]\s*/, ''), 34, 700, muted, inner, 1.35, 2)
  y += 12

  poll.questions.forEach((q, qi) => {
    y += 24
    const number = poll.kind === 'event' ? `${qi + 1}. ` : ''
    lines(number + (extractPlainText(q.html) || '질문'), 46, 900, ink, inner, 1.3, 3)
    y += 18
    const top = Math.max(0, ...q.options.map((o) => votesOf(poll.counts?.[o.id])))
    q.options.forEach((o, oi) => {
      const votes = votesOf(poll.counts?.[o.id])
      const percent = participants > 0 ? Math.round((votes / participants) * 100) : 0
      const isTop = top > 0 && votes === top
      const right = `${votes.toLocaleString('ko-KR')}표 · ${percent}%`
      ctx.font = `800 32px ${font}`
      const rightWidth = ctx.measureText(right).width
      y += 14
      const labelLines = (() => {
        ctx.font = `${isTop ? 800 : 600} 34px ${font}`
        return wrapText(ctx, `${isTop ? '★ ' : ''}${optionLabel(o, oi)}`, inner - rightWidth - 24, 2)
      })()
      labelLines.forEach((line, li) => {
        y += 34
        text(line, PAD, 34, isTop ? 800 : 600, ink)
        if (li === 0) text(right, IMAGE_WIDTH - PAD, 32, 800, ink, 'right')
        y += 10
      })
      y += 6
      if (draw) {
        ctx.fillStyle = '#e4e4e7'
        roundRect(ctx, PAD, y, inner, 22, 11)
        ctx.fill()
        if (percent > 0) {
          ctx.fillStyle = bar
          ctx.globalAlpha = isTop ? 1 : 0.55
          roundRect(ctx, PAD, y, Math.max(22, (inner * percent) / 100), 22, 11)
          ctx.fill()
          ctx.globalAlpha = 1
        }
      }
      y += 22 + 14
    })
  })

  // 꼬리: 참여 인원 / 사이트
  y += 30
  if (draw) {
    ctx.fillStyle = '#e4e4e7'
    ctx.fillRect(PAD, y, inner, 2)
  }
  y += 2 + 46
  const who = `${participants.toLocaleString('ko-KR')}명 참여${poll.guests > 0 ? ` (회원 ${poll.members.toLocaleString('ko-KR')} · 비로그인 ${poll.guests.toLocaleString('ko-KR')})` : ''}`
  text(who, PAD, 30, 700, ink)
  text('SFAClan', IMAGE_WIDTH - PAD, 30, 900, muted, 'right')
  y += PAD - 10
  return Math.ceil(y)
}

/** 결과를 보여줄 수 있는 투표인지 (숨긴 결과는 마감된 뒤에만) */
export const canSharePollResult = (poll: PollView) => poll.counts !== null && (!poll.hide_results || poll.closed)

export const renderPollResultImage = async (poll: PollView, title: string | null): Promise<Blob> => {
  const font = (typeof document !== 'undefined' && getComputedStyle(document.body).fontFamily) || 'sans-serif'
  try {
    await document.fonts?.ready
  } catch {
    // 글꼴을 기다리지 못해도 기본 글꼴로 그림
  }
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('canvas')
  const height = layout(ctx, poll, title, font, false)
  canvas.width = IMAGE_WIDTH
  canvas.height = height
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, IMAGE_WIDTH, height)
  layout(ctx, poll, title, font, true)
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('image')
  return blob
}

export const pollImageFileName = (title: string | null) => `투표결과_${safeName(title || '')}_${stamp()}.png`
