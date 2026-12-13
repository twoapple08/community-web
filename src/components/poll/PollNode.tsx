'use client'

// 본문 에디터 안의 투표 자리. 글에는 id 만 저장하고, 내용은 PollEditorContext 의 목록에서 찾아 그대로 보여 줌

import { createContext, useContext, useState } from 'react'
import { mergeAttributes, Node, NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from '@tiptap/react'
import { Pencil, Trash2 } from 'lucide-react'
import CustomPopup from '@/components/CustomPopup'
import { draftToPreview, type PollDraft } from '@/lib/polls'
import PollCard from './PollCard'

export const PollEditorContext = createContext<{ polls: PollDraft[]; onEdit: ((id: string) => void) | null }>({ polls: [], onEdit: null })

function PollNodeView({ node, deleteNode, selected }: ReactNodeViewProps) {
  const { polls, onEdit } = useContext(PollEditorContext)
  const [askDelete, setAskDelete] = useState(false)
  const draft = polls.find((p) => p.id === node.attrs.pollId)
  const buttonClass = 'min-h-9 px-3 text-xs font-bold inline-flex items-center gap-1.5 border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900'

  return (
    <NodeViewWrapper className={`my-3 select-none ${selected ? 'outline-2 outline-orange-500' : ''}`} contentEditable={false}>
      {draft && (
        <div className="flex justify-end gap-1.5">
          {onEdit && (
            <button type="button" onClick={() => onEdit(draft.id)} className={`${buttonClass} text-zinc-800 dark:text-zinc-200`}>
              <Pencil className="w-3.5 h-3.5" /> 투표 수정
            </button>
          )}
          <button type="button" onClick={() => setAskDelete(true)} className={`${buttonClass} text-red-600 dark:text-red-400`}>
            <Trash2 className="w-3.5 h-3.5" /> 삭제
          </button>
        </div>
      )}
      {draft ? (
        <PollCard poll={draftToPreview(draft)} mode="readonly" />
      ) : (
        <p className="p-4 border border-zinc-300 dark:border-zinc-700 text-center text-xs text-zinc-500 dark:text-zinc-400">투표</p>
      )}
      <CustomPopup
        isOpen={askDelete}
        type="confirm"
        title="투표 삭제"
        message={
          draft?.voteCount
            ? `이 투표를 글에서 뺄까요?\n글을 저장하면 ${draft.voteCount}명의 투표 기록도 함께 삭제되며 되돌릴 수 없습니다.`
            : '이 투표를 글에서 뺄까요?'
        }
        confirmText="삭제"
        isDanger
        onConfirm={() => {
          setAskDelete(false)
          deleteNode()
        }}
        onCancel={() => setAskDelete(false)}
      />
    </NodeViewWrapper>
  )
}

export const SfaPollNode = Node.create({
  name: 'sfaPoll',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return {
      pollId: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-sfa-poll'),
        renderHTML: (attrs) => (attrs.pollId ? { 'data-sfa-poll': attrs.pollId } : {}),
      },
    }
  },
  parseHTML() {
    return [{ tag: 'div[data-sfa-poll]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes)]
  },
  addNodeView() {
    return ReactNodeViewRenderer(PollNodeView)
  },
})
