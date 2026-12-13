// 에디터 글자 서식 (본문 에디터와 투표 질문·선택지 입력칸이 같이 씀)
import { Mark, mergeAttributes } from '@tiptap/react'
import type { Selection, EditorState, Transaction } from '@tiptap/pm/state'
import type { Node as PMNode } from '@tiptap/pm/model'
import { applyTextStylePatch, textMarkAttrsToCss, type TextStylePatch } from '@/lib/colorUtils'

// 한 span 에 여러 스타일(글씨 색 + 크기 + 글꼴 + 배경색 등)이 함께 있어도 각 서식이 모두 읽히도록
// - consuming: false → 이 규칙이 맞아도 다른 서식 규칙도 계속 검사 (예전에는 첫 서식 하나만 남고 나머지가 사라짐)
// - 해당 스타일 값이 실제로 있을 때만 매치 (예: 'background-color' 가 'color' 로 잘못 읽혀 형광펜이 사라지던 문제)
const styledSpanRule = (hasStyle: (el: HTMLElement) => boolean) => ({
  tag: 'span[style]',
  consuming: false,
  getAttrs: (el: HTMLElement) => (hasStyle(el) ? {} : false),
})

export const CustomUnderline = Mark.create({
  name: 'customUnderline',
  parseHTML() {
    return [{ tag: 'u' }, { style: 'text-decoration=underline' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['u', mergeAttributes(HTMLAttributes), 0]
  },
  // 기본 밑줄 확장은 끔 (툴바 밑줄과 Ctrl+U 밑줄이 서로 다른 서식이라 툴바로 지울 수 없던 문제)
  addKeyboardShortcuts() {
    return {
      'Mod-u': () => this.editor.commands.toggleMark(this.name),
      'Mod-U': () => this.editor.commands.toggleMark(this.name),
    }
  },
})

const readTextStroke = (el: HTMLElement): string | null =>
  el.style.getPropertyValue('-webkit-text-stroke') || el.style.webkitTextStroke || null

// 글씨 색 + 테두리(-webkit-text-stroke) + 글로우(text-shadow) 를 한 span 에 함께 저장
// (예전 글의 color 만 있는 span 도 그대로 읽고 씀)
export const CustomColor = Mark.create({
  name: 'customColor',
  addAttributes() {
    // 스타일 문자열은 renderHTML 에서 한 번에 만듦 (테두리에는 paint-order 도 함께 필요)
    return {
      color: {
        default: null,
        // 빈 문자열 대신 null 로 통일 (같은 모양인데 서로 다른 서식으로 취급돼 쪼개지던 문제)
        parseHTML: el => el.style.color || el.getAttribute('color') || null,
        renderHTML: () => ({}),
      },
      stroke: {
        default: null,
        parseHTML: el => readTextStroke(el),
        renderHTML: () => ({}),
      },
      glow: {
        default: null,
        parseHTML: el => el.style.textShadow || null,
        renderHTML: () => ({}),
      },
    }
  },
  parseHTML() {
    return [
      styledSpanRule((el) => Boolean(el.style.color || readTextStroke(el) || el.style.textShadow)),
      // 다른 곳에서 붙여 넣은 옛 <font color> 글씨 색
      { tag: 'font[color]', consuming: false },
    ]
  },
  renderHTML({ mark, HTMLAttributes }) {
    const style = textMarkAttrsToCss(mark.attrs)
    return ['span', mergeAttributes(HTMLAttributes, style ? { style } : {}), 0]
  },
})

export const CustomFontSize = Mark.create({
  name: 'customFontSize',
  addAttributes() {
    return {
      size: {
        default: null,
        parseHTML: el => el.style.fontSize || null,
        renderHTML: attrs => attrs.size ? { style: `font-size: ${attrs.size}` } : {},
      },
    }
  },
  parseHTML() {
    return [styledSpanRule((el) => Boolean(el.style.fontSize))]
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes), 0]
  },
})

export const CustomFontFamily = Mark.create({
  name: 'customFontFamily',
  addAttributes() {
    return {
      family: {
        default: null,
        parseHTML: el => el.style.fontFamily || null,
        renderHTML: attrs => attrs.family ? { style: `font-family: ${attrs.family}` } : {},
      },
    }
  },
  parseHTML() {
    return [styledSpanRule((el) => Boolean(el.style.fontFamily))]
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes), 0]
  },
})

export const CustomHighlight = Mark.create({
  name: 'customHighlight',
  // 굵게·글씨 색 등 다른 서식보다 바깥에 그려지게 → 형광펜 안에 여러 색/굵기가 섞여도 한 덩어리로 유지
  // (예전에는 형광펜이 조각나 조각마다 좌우 여백이 붙어 글자 사이가 벌어짐)
  priority: 200,
  addAttributes() {
    return {
      color: {
        default: null,
        parseHTML: el => el.style.backgroundColor || null,
        renderHTML: attrs => attrs.color ? { style: `background-color: ${attrs.color}; padding: 0 4px;` } : {},
      },
    }
  },
  parseHTML() {
    return [{ tag: 'mark', consuming: false }, styledSpanRule((el) => Boolean(el.style.backgroundColor))]
  },
  renderHTML({ HTMLAttributes }) {
    return ['mark', mergeAttributes(HTMLAttributes), 0]
  },
})

// 선택한 모든 구간의 글자 조각을 차례로 방문 (표에서 여러 칸을 선택하면 칸마다 구간이 따로 있음)
export const forEachSelectedText = (
  doc: PMNode,
  selection: Selection,
  visit: (node: PMNode, start: number, end: number, pos: number) => void
) => {
  selection.ranges.forEach(({ $from, $to }) => {
    const from = $from.pos
    const to = $to.pos
    doc.nodesBetween(from, to, (node, pos) => {
      if (!node.isText) return
      const start = Math.max(from, pos)
      const end = Math.min(to, pos + node.nodeSize)
      if (start < end) visit(node, start, end, pos)
    })
  })
}

// 선택 구간의 글자마다 기존 글씨 색/테두리/글로우에 '바꾼 항목만' 합쳐서 적용 (한 번의 되돌리기 단위)
// → 여러 색이 섞인 글자에 테두리만 켜도 각 글자의 색이 그대로 유지됨
// 선택이 없으면 커서에서 이어서 쓸 글자 서식(저장된 서식)에 적용
export const textPatchCommand =
  (patch: TextStylePatch) =>
  ({ tr, state }: { tr: Transaction; state: EditorState }): boolean => {
    const type = state.schema.marks.customColor
    if (!type) return false
    if (state.selection.empty) {
      const current = type.isInSet(state.storedMarks ?? state.selection.$from.marks())
      const next = applyTextStylePatch(current?.attrs, patch)
      tr.removeStoredMark(type)
      if (next.color || next.stroke || next.glow) tr.addStoredMark(type.create(next))
      return true
    }
    forEachSelectedText(state.doc, state.selection, (node, start, end) => {
      const next = applyTextStylePatch(type.isInSet(node.marks)?.attrs, patch)
      if (!next.color && !next.stroke && !next.glow) tr.removeMark(start, end, type)
      else tr.addMark(start, end, type.create(next))
    })
    return true
  }

export const PRESET_FONT_SIZES = ['11px', '13px', '15px', '16px', '18px', '20px', '24px', '28px', '32px', '36px']
export const FONT_FAMILIES = [
  { label: '맑은 고딕 (기본)', value: "'Malgun Gothic', sans-serif" },
  { label: '나눔고딕', value: "'Nanum Gothic', sans-serif" },
  { label: '바탕체 (명조)', value: "'Batang', serif" },
  { label: '궁서체', value: "'Gungsuh', cursive" },
  { label: '프리텐다드', value: "'Pretendard', sans-serif" },
  { label: '고정폭 (코딩)', value: "monospace" },
  { label: 'Arial', value: "Arial, sans-serif" },
  { label: 'Times New Roman', value: "'Times New Roman', serif" },
]
