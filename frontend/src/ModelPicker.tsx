import { Bot, Check, ChevronUp, Laptop, Sparkles, Zap } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { ModelCatalog } from './workbenchApi'

const modelIcons = new Map([
  ['deepseek-flash', Zap],
  ['deepseek-v4-pro', Sparkles],
  ['local-rules', Laptop],
])

interface ModelPickerProps {
  models?: ModelCatalog['models']
  selectedId?: string
  label: string
  describedBy?: string
  onSelect: (modelId: string) => void
}

export function ModelPicker({ models, selectedId, label, describedBy, onSelect }: ModelPickerProps) {
  const [initialIndex, setInitialIndex] = useState<number | null>(null)
  const menuId = useId()
  const pickerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const available = Boolean(models?.length)
  const open = initialIndex !== null && available

  useLayoutEffect(() => {
    if (initialIndex === null) return
    if (!models?.length) {
      setInitialIndex(null)
      return
    }
    menuRef.current?.querySelectorAll('button')[Math.min(initialIndex, models.length - 1)]?.focus()
  }, [initialIndex, models])

  useEffect(() => {
    if (!open) return
    function closeFromOutside(event: PointerEvent) {
      if (!pickerRef.current?.contains(event.target as Node)) setInitialIndex(null)
    }
    document.addEventListener('pointerdown', closeFromOutside)
    return () => document.removeEventListener('pointerdown', closeFromOutside)
  }, [open])

  function closeAndReturnFocus() {
    setInitialIndex(null)
    triggerRef.current?.focus({ preventScroll: true })
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (!models?.length) return
    if (!open) {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      event.preventDefault()
      setInitialIndex(event.key === 'ArrowDown' ? 0 : models.length - 1)
      return
    }
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
      }
      closeAndReturnFocus()
      return
    }

    const options = Array.from(menuRef.current?.querySelectorAll('button') ?? [])
    const currentIndex = options.indexOf(document.activeElement as HTMLButtonElement)
    const lastIndex = options.length - 1
    let nextIndex: number
    switch (event.key) {
      case 'ArrowDown': nextIndex = currentIndex === lastIndex ? 0 : currentIndex + 1; break
      case 'ArrowUp': nextIndex = currentIndex <= 0 ? lastIndex : currentIndex - 1; break
      case 'Home': nextIndex = 0; break
      case 'End': nextIndex = lastIndex; break
      default: return
    }
    event.preventDefault()
    options[nextIndex]?.focus()
  }

  return (
    <div className="composer-model" ref={pickerRef} onKeyDown={navigate} onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setInitialIndex(null)
    }}>
      <button
        ref={triggerRef}
        className="composer-model-trigger"
        type="button"
        aria-label={`回复模型：${label}`}
        aria-describedby={describedBy}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={!available}
        title={label}
        onClick={() => {
          if (open) setInitialIndex(null)
          else setInitialIndex(Math.max(0, models?.findIndex(({ id }) => id === selectedId) ?? 0))
        }}
      >
        <span>{label}</span>
        <ChevronUp size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="composer-model-menu" id={menuId} ref={menuRef} role="menu" aria-label="回复模型">
          {models?.map(({ id, label: modelLabel }) => {
            const Icon = modelIcons.get(id) ?? Bot
            const selected = id === selectedId
            return (
              <button
                key={id}
                className="composer-model-option"
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                tabIndex={-1}
                onClick={() => {
                  onSelect(id)
                  closeAndReturnFocus()
                }}
              >
                <span className="composer-model-icon"><Icon size={16} aria-hidden="true" /></span>
                <span className="composer-model-name">{modelLabel}</span>
                {selected && <Check className="composer-model-check" size={16} aria-hidden="true" />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
