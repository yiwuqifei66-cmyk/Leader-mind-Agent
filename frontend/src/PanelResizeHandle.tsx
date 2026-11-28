import { useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'

interface PanelResizeHandleProps {
  side: 'left' | 'right'
  panelId: string
  label: string
  width: number
  limits: { min: number; max: number }
  onResize: (width: number) => void
}

export function PanelResizeHandle({ side, panelId, label, width, limits, onResize }: PanelResizeHandleProps) {
  const drag = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const direction = side === 'left' ? 1 : -1

  function resize(nextWidth: number) {
    onResize(Math.min(limits.max, Math.max(limits.min, Math.round(nextWidth))))
  }

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    event.currentTarget.focus({ preventScroll: true })
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: width }
    setDragging(true)
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current
    if (current?.pointerId !== event.pointerId) return
    resize(current.startWidth + direction * (event.clientX - current.startX))
  }

  function resizeWithKey(event: KeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? 48 : 16
    switch (event.key) {
      case 'ArrowLeft': resize(width - direction * step); break
      case 'ArrowRight': resize(width + direction * step); break
      case 'Home': resize(limits.min); break
      case 'End': resize(limits.max); break
      default: return
    }
    event.preventDefault()
  }

  return (
    <div
      className={`panel-resize panel-resize-${side}`}
      data-dragging={dragging}
      role="separator"
      aria-label={label}
      aria-controls={panelId}
      aria-orientation="vertical"
      aria-valuemin={limits.min}
      aria-valuemax={limits.max}
      aria-valuenow={width}
      aria-valuetext={`${width} 像素`}
      tabIndex={0}
      onPointerDown={startDrag}
      onPointerMove={moveDrag}
      onLostPointerCapture={() => {
        drag.current = null
        setDragging(false)
      }}
      onKeyDown={resizeWithKey}
    />
  )
}
