import { Check, ChevronDown } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'

export type PersonalSelectOption = { value: string; label: string }

export function PersonalSelect({
  value,
  options,
  onChange,
  disabled,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
}: {
  value: string
  options: PersonalSelectOption[]
  onChange: (value: string) => void
  disabled?: boolean
  'aria-label'?: string
  'aria-labelledby'?: string
}) {
  const [initialIndex, setInitialIndex] = useState<number | null>(null)
  const menuId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const open = initialIndex !== null
  const selected = options.find((option) => option.value === value) ?? options[0]

  useLayoutEffect(() => {
    if (initialIndex === null) return
    menuRef.current?.querySelectorAll('button')[Math.min(initialIndex, Math.max(options.length - 1, 0))]?.focus()
  }, [initialIndex, options.length])

  useEffect(() => {
    if (!open) return
    function closeFromOutside(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setInitialIndex(null)
    }
    document.addEventListener('pointerdown', closeFromOutside)
    return () => document.removeEventListener('pointerdown', closeFromOutside)
  }, [open])

  function closeAndReturnFocus() {
    setInitialIndex(null)
    triggerRef.current?.focus({ preventScroll: true })
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (!options.length) return
    if (!open) {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      event.preventDefault()
      setInitialIndex(event.key === 'ArrowDown' ? 0 : options.length - 1)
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

    const buttons = Array.from(menuRef.current?.querySelectorAll('button') ?? [])
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const lastIndex = buttons.length - 1
    let nextIndex: number
    switch (event.key) {
      case 'ArrowDown': nextIndex = currentIndex === lastIndex ? 0 : currentIndex + 1; break
      case 'ArrowUp': nextIndex = currentIndex <= 0 ? lastIndex : currentIndex - 1; break
      case 'Home': nextIndex = 0; break
      case 'End': nextIndex = lastIndex; break
      default: return
    }
    event.preventDefault()
    buttons[nextIndex]?.focus()
  }

  return (
    <div className="personal-select" ref={rootRef} onKeyDown={navigate} onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setInitialIndex(null)
    }}>
      <button
        ref={triggerRef}
        className="personal-select-trigger"
        type="button"
        aria-label={ariaLabelledBy ? undefined : ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={disabled}
        onClick={() => {
          if (open) setInitialIndex(null)
          else setInitialIndex(Math.max(0, options.findIndex((option) => option.value === value)))
        }}
      >
        <span>{selected?.label ?? '请选择'}</span>
        <ChevronDown size={15} aria-hidden="true" />
      </button>
      {open && (
        <div className="personal-select-menu" id={menuId} ref={menuRef} role="listbox" aria-label={ariaLabel} aria-labelledby={ariaLabelledBy}>
          {options.map(({ value: optionValue, label }) => {
            const checked = optionValue === value
            return (
              <button
                key={optionValue || '__empty'}
                className="personal-select-option"
                type="button"
                role="option"
                aria-selected={checked}
                tabIndex={-1}
                onClick={() => {
                  onChange(optionValue)
                  closeAndReturnFocus()
                }}
              >
                <span>{label}</span>
                {checked && <Check size={15} aria-hidden="true" />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
