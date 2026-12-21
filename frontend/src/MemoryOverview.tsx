import { BookOpenText, Check, MessageCircle, Pencil, Sparkles, Trash2 } from 'lucide-react'
import type { MemoryItem, MemorySource } from './personalApi'
import { displayPersonalDate } from './PersonalWorkspace'

export function memoryOverview(items: MemoryItem[], tab: 'active' | 'review', selectedId?: string) {
  const active = items.filter(item => item.status === 'active')
  const review = items.filter(item => item.status !== 'active')
  const visible = tab === 'active' ? active : review
  const preferences = visible.filter(item => item.kind === 'preference')
  const facts = visible.filter(item => item.kind === 'fact')
  const selected = visible.find(item => item.id === selectedId) ?? preferences[0] ?? facts[0]
  return { active: active.length, review: review.length, preferences, facts, selected }
}

export function MemoryExample({ item }: { item: MemoryItem }) {
  return (
    <section className="memory-example">
      <h3><Sparkles size={18} />记忆如何影响回答？</h3>
      {item.status !== 'active' && <p>这条记忆尚未确认，不会用于回答。</p>}
      {item.kind === 'fact' ? <p>这条背景事实暂无对应示例。</p> : (
        <>
          <p>通用示例 · 仅演示表达长短，未调用模型。</p>
          <strong>家长想改期，怎么回复？</strong>
          <div><b>普通表达</b>请问您希望改到哪一天？我先核对可预约的场次，再和您确认。</div>
          <div><b>简洁表达</b>您哪天方便？我先查场次再确认。</div>
        </>
      )}
    </section>
  )
}

type MemoryGroupProps = {
  items: MemoryItem[]
  selected?: MemoryItem
  pending: boolean
  onSelect: (id: string) => void
  onEdit: (item: MemoryItem) => void
  onRemove: (item: MemoryItem) => void
  onOpenSource: (source: MemorySource) => void
}

export function MemoryGroup({ items, selected, pending, onSelect, onEdit, onRemove, onOpenSource }: MemoryGroupProps) {
  if (!items.length) return null
  const preference = items[0]?.kind === 'preference'
  const Icon = preference ? MessageCircle : BookOpenText
  return (
    <section className="memory-group">
      <h3><Icon size={18} />{preference ? '个人偏好' : '背景事实'}<small>{items.length}</small></h3>
      <ul className="memory-grid">
        {items.map(item => {
          const current = selected?.id === item.id
          const active = item.status === 'active'
          return (
            <li key={item.id} className={item.text.length > 85 ? 'memory-long' : undefined}>
              <div className="memory-entry" data-selected={current}>
                <button type="button" className="memory-select" aria-pressed={current} onClick={() => onSelect(item.id)}>
                  {item.text}
                  {current && <Check size={16} aria-hidden />}
                </button>
                <small>{item.status === 'suspended' && '待复核 · '}{item.scope} · 版本 {item.version} · {displayPersonalDate(item.updatedAt)}</small>
                {item.confirmedAt && <small>本人确认于 {displayPersonalDate(item.confirmedAt)}</small>}
                <div className="memory-actions">
                  {item.sources.length > 0 && (
                    <details>
                      <summary>来源（{item.sources.length}）</summary>
                      {item.sources.map((source, index) => (
                        <p key={index}>
                          {source.kind === 'message' ? '站内发言' : source.kind === 'paste' ? '粘贴的本人发言' : '本人确认'} · {source.quote}
                          {source.conversationId && <button type="button" onClick={() => onOpenSource(source)}>查看来源</button>}
                        </p>
                      ))}
                    </details>
                  )}
                  <button type="button" disabled={pending} onClick={() => onEdit(item)}>
                    <Pencil size={14} />{active ? '修改' : '核对并确认'}
                  </button>
                  <button type="button" disabled={pending} onClick={() => onRemove(item)}>
                    <Trash2 size={14} />{item.status === 'pending' ? '忽略' : '删除'}
                  </button>
                </div>
              </div>
              {current && <MemoryExample item={item} />}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
