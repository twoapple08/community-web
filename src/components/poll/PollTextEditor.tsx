'use client'

// 투표 질문·선택지 입력칸: 본문 에디터와 같은 글자 서식(굵게, 색, 크기, 글꼴, 형광펜)을 쓰는 한 문단 에디터
// - 글자를 선택하지 않고 서식을 누르면 칸 전체에 적용

import { useLayoutEffect, useState } from 'react'
import { EditorContent, Extension, Node, useEditor } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { Bold, Highlighter, Italic, Palette, Strikethrough, Underline as UnderlineIcon } from 'lucide-react'
import ColorStudio, { type ColorStudioMode } from '@/components/editor/ColorStudio'
import {
  CustomColor,
  CustomFontFamily,
  CustomFontSize,
  CustomHighlight,
  CustomUnderline,
  FONT_FAMILIES,
  PRESET_FONT_SIZES,
  textPatchCommand,
} from '@/components/editor/textMarks'
import { markAttrsToTextStyle, type TextStylePatch, type TextStyleValue } from '@/lib/colorUtils'

const OneParagraphDoc = Node.create({ name: 'doc', topNode: true, content: 'paragraph' })
const EnterAsLineBreak = Extension.create({
  name: 'enterAsLineBreak',
  priority: 1000,
  addKeyboardShortcuts() {
    return { Enter: () => this.editor.commands.setHardBreak() }
  },
})

/** <p>...</p> 껍데기를 벗긴 안쪽 서식만 저장 */
const toInlineHtml = (html: string) => html.replace(/^<p[^>]*>/, '').replace(/<\/p>$/, '')

interface PollTextEditorProps {
  html: string
  onChange: (html: string) => void
  label: string
  maxChars: number
}

interface StudioState {
  mode: ColorStudioMode
  from: number
  to: number
  text: string
  initialText: TextStyleValue
  initialHighlight: string | null
}

export default function PollTextEditor({ html, onChange, label, maxChars }: PollTextEditorProps) {
  const [studio, setStudio] = useState<StudioState | null>(null)
  const [length, setLength] = useState<number | null>(null)

  const editor = useEditor({
    // 이 칸은 누른 뒤에만 생기므로(서버에서 그리지 않음) 바로 만들어 커서를 넣음
    immediatelyRender: true,
    extensions: [
      OneParagraphDoc,
      StarterKit.configure({
        document: false,
        heading: false,
        blockquote: false,
        bulletList: false,
        orderedList: false,
        listItem: false,
        listKeymap: false,
        codeBlock: false,
        code: false,
        horizontalRule: false,
        link: false,
        underline: false,
        trailingNode: false,
      }),
      EnterAsLineBreak,
      CustomUnderline,
      CustomColor,
      CustomFontSize,
      CustomFontFamily,
      CustomHighlight,
    ],
    content: `<p>${html}</p>`,
    editorProps: {
      attributes: {
        class: 'px-3 py-2.5 min-h-11 text-sm text-zinc-900 dark:text-zinc-100 focus:outline-none break-words',
        'aria-label': label,
      },
    },
    onCreate: ({ editor: e }) => setLength(e.getText().trim().length),
    onUpdate: ({ editor: e }) => {
      setLength(e.getText().trim().length)
      onChange(e.isEmpty ? '' : toInlineHtml(e.getHTML()))
    },
    shouldRerenderOnTransaction: true,
  })

  // 누른 그 순간에 커서를 넣어야 아이폰에서도 키보드가 바로 뜨고 첫 글자가 빠지지 않음
  useLayoutEffect(() => {
    editor.view.dom.focus({ preventScroll: true })
    editor.commands.setTextSelection(editor.state.doc.content.size)
  }, [editor])

  /** 선택한 글자가 없으면 칸 전체 */
  const targetRange = () => {
    const { from, to, empty } = editor.state.selection
    return empty ? { from: 1, to: editor.state.doc.content.size - 1 } : { from, to }
  }
  const chain = () => editor.chain().focus().setTextSelection(targetRange())

  const openStudio = (mode: ColorStudioMode) => {
    const range = targetRange()
    setStudio({
      mode,
      ...range,
      text: editor.state.doc.textBetween(range.from, range.to, ' ').slice(0, 24),
      initialText: markAttrsToTextStyle(editor.getAttributes('customColor')),
      initialHighlight: (editor.getAttributes('customHighlight').color as string | undefined) ?? null,
    })
  }

  const applyStudio = (value: { textPatch?: TextStylePatch; highlight?: string }) => {
    if (!studio) return
    const target = editor.chain().focus().setTextSelection({ from: studio.from, to: studio.to })
    if (studio.mode === 'text' && value.textPatch) target.command(textPatchCommand(value.textPatch)).run()
    else if (studio.mode === 'highlight' && value.highlight) target.setMark('customHighlight', { color: value.highlight }).run()
    setStudio(null)
  }

  const clearStudio = () => {
    if (!studio) return
    editor
      .chain()
      .focus()
      .setTextSelection({ from: studio.from, to: studio.to })
      .unsetMark(studio.mode === 'text' ? 'customColor' : 'customHighlight')
      .run()
    setStudio(null)
  }

  const toolClass = (active: boolean) =>
    `min-w-9 min-h-9 flex items-center justify-center hover:bg-zinc-200 dark:hover:bg-zinc-700 ${active ? 'bg-zinc-200 dark:bg-zinc-700 text-emerald-600 dark:text-emerald-400' : ''}`
  const selectClass = 'min-h-9 max-w-24 px-1 text-xs bg-transparent border border-zinc-300 dark:border-zinc-700 dark:[&>option]:bg-zinc-900'
  const icon = 'w-4 h-4'
  const fontSize = (editor.getAttributes('customFontSize').size as string | undefined) ?? ''
  const fontFamily = (editor.getAttributes('customFontFamily').family as string | undefined) ?? ''
  // 브라우저가 따옴표·띄어쓰기를 바꿔 저장해도 목록의 글꼴과 맞춰 봄
  const plain = (value: string) => value.replace(/["'\s]/g, '').toLowerCase()
  const knownFont = FONT_FAMILIES.find((f) => plain(f.value) === plain(fontFamily))?.value ?? ''

  return (
    <div className="border-2 border-blue-600 bg-white dark:bg-zinc-900">
      <div className="flex flex-wrap items-center gap-0.5 p-1 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-zinc-700 dark:text-zinc-300">
        <button type="button" title="굵게" aria-label="굵게" onClick={() => chain().toggleBold().run()} className={toolClass(editor.isActive('bold'))}>
          <Bold className={icon} />
        </button>
        <button type="button" title="기울임" aria-label="기울임" onClick={() => chain().toggleItalic().run()} className={toolClass(editor.isActive('italic'))}>
          <Italic className={icon} />
        </button>
        <button type="button" title="밑줄" aria-label="밑줄" onClick={() => chain().toggleMark('customUnderline').run()} className={toolClass(editor.isActive('customUnderline'))}>
          <UnderlineIcon className={icon} />
        </button>
        <button type="button" title="취소선" aria-label="취소선" onClick={() => chain().toggleStrike().run()} className={toolClass(editor.isActive('strike'))}>
          <Strikethrough className={icon} />
        </button>
        <button type="button" title="글씨 색·테두리·글로우" aria-label="글씨 색" onClick={() => openStudio('text')} className={toolClass(editor.isActive('customColor'))}>
          <Palette className={icon} />
        </button>
        <button type="button" title="형광펜" aria-label="형광펜" onClick={() => openStudio('highlight')} className={toolClass(editor.isActive('customHighlight'))}>
          <Highlighter className={icon} />
        </button>
        <select
          aria-label="글꼴 크기"
          value={PRESET_FONT_SIZES.includes(fontSize) ? fontSize : ''}
          onChange={(e) =>
            e.target.value ? chain().setMark('customFontSize', { size: e.target.value }).run() : chain().unsetMark('customFontSize').run()
          }
          className={selectClass}
        >
          <option value="">크기</option>
          {PRESET_FONT_SIZES.map((size) => (
            <option key={size} value={size}>
              {size}
            </option>
          ))}
        </select>
        <select
          aria-label="글꼴"
          value={knownFont}
          onChange={(e) =>
            e.target.value ? chain().setMark('customFontFamily', { family: e.target.value }).run() : chain().unsetMark('customFontFamily').run()
          }
          className={selectClass}
        >
          <option value="">글꼴</option>
          {FONT_FAMILIES.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </select>
        {length !== null && (
          <span className={`ml-auto px-1 text-[11px] ${length > maxChars ? 'font-bold text-red-600 dark:text-red-400' : 'text-zinc-500 dark:text-zinc-400'}`}>
            {length}/{maxChars}
          </span>
        )}
      </div>
      <EditorContent editor={editor} />

      <ColorStudio
        isOpen={studio !== null}
        mode={studio?.mode ?? 'text'}
        initialText={studio?.initialText}
        initialHighlight={studio?.initialHighlight ?? null}
        preview={{ text: studio?.text ?? '' }}
        onApply={applyStudio}
        onClear={clearStudio}
        onClose={() => setStudio(null)}
      />
    </div>
  )
}
