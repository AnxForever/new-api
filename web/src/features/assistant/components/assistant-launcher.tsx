/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { useQuery } from '@tanstack/react-query'
import { MessageCircle } from 'lucide-react'
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { useTranslation } from 'react-i18next'

import { LoadingState } from '@/components/loading-state'
import { Button } from '@/components/ui/button'
import { statusQueryOptions } from '@/lib/status-query'
import { useAuthStore } from '@/stores/auth-store'

const AssistantPanel = lazy(() => import('./assistant-panel'))

/** The launcher is draggable so it never covers the page content it sits on. */
const LAUNCHER_STORAGE_KEY = 'floating-window:assistant-launcher'
const LAUNCHER_SIZE = 48
const LAUNCHER_MARGIN = 8
const LAUNCHER_DEFAULT_INSET = 24
/** Movement past this many pixels is a drag, not a click. */
const DRAG_THRESHOLD = 4

type LauncherPosition = { x: number; y: number }

function clampLauncher(position: LauncherPosition): LauncherPosition {
  const maxX = Math.max(
    LAUNCHER_MARGIN,
    window.innerWidth - LAUNCHER_SIZE - LAUNCHER_MARGIN
  )
  const maxY = Math.max(
    LAUNCHER_MARGIN,
    window.innerHeight - LAUNCHER_SIZE - LAUNCHER_MARGIN
  )
  return {
    x: Math.min(Math.max(LAUNCHER_MARGIN, position.x), maxX),
    y: Math.min(Math.max(LAUNCHER_MARGIN, position.y), maxY),
  }
}

function readLauncherPosition(): LauncherPosition | null {
  try {
    const raw = window.localStorage.getItem(LAUNCHER_STORAGE_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const stored = parsed as Record<string, unknown>
    if (typeof stored.x !== 'number' || typeof stored.y !== 'number') {
      return null
    }
    return { x: stored.x, y: stored.y }
  } catch {
    return null
  }
}

function defaultLauncherPosition(): LauncherPosition {
  return {
    x: window.innerWidth - LAUNCHER_SIZE - LAUNCHER_DEFAULT_INSET,
    y: window.innerHeight - LAUNCHER_SIZE - LAUNCHER_DEFAULT_INSET,
  }
}

const PANEL_WIDTH = 380
const PANEL_HEIGHT = 560
const PANEL_GAP = 12

/**
 * Opens the panel beside wherever the launcher currently sits: above it in the
 * lower half of the screen, below it in the upper half, aligned to the nearer
 * side. The window clamps itself, so an out-of-range value is safe.
 */
function panelPosition(launcher: LauncherPosition): LauncherPosition {
  const x =
    launcher.x < window.innerWidth / 2
      ? launcher.x
      : launcher.x + LAUNCHER_SIZE - PANEL_WIDTH
  const y =
    launcher.y > window.innerHeight / 2
      ? launcher.y - PANEL_GAP - PANEL_HEIGHT
      : launcher.y + LAUNCHER_SIZE + PANEL_GAP
  return { x, y }
}

export function AssistantLauncher() {
  const { t } = useTranslation()
  const { data: status } = useQuery(statusQueryOptions)
  const userId = useAuthStore((state) => state.auth.user?.id)
  const sessionId = useAuthStore((state) => state.auth.session?.sid)
  const [open, setOpen] = useState(false)
  const launcher = useRef<HTMLButtonElement>(null)
  const [position, setPosition] = useState<LauncherPosition>(() =>
    clampLauncher(readLauncherPosition() ?? defaultLauncherPosition())
  )
  const dragRef = useRef<{
    pointerId: number
    offsetX: number
    offsetY: number
    moved: boolean
  } | null>(null)
  /** Set when a drag ended, so the click that follows does not open the panel. */
  const suppressClickRef = useRef(false)

  const close = useCallback(() => {
    setOpen(false)
    launcher.current?.focus()
  }, [])

  const persist = useCallback((next: LauncherPosition) => {
    try {
      window.localStorage.setItem(
        LAUNCHER_STORAGE_KEY,
        JSON.stringify({ x: next.x, y: next.y })
      )
    } catch {
      // Storage may be unavailable; the launcher still works for this session.
    }
  }, [])

  useEffect(() => {
    const keepInViewport = () =>
      setPosition((previous) => clampLauncher(previous))
    window.addEventListener('resize', keepInViewport)
    return () => window.removeEventListener('resize', keepInViewport)
  }, [])

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return
    // A fresh press starts a fresh interaction, so any leftover suppression
    // from an earlier drag is stale by now.
    suppressClickRef.current = false
    dragRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX - position.x,
      offsetY: event.clientY - position.y,
      moved: false,
    }
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      event.currentTarget.setPointerCapture(event.pointerId)
    }
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const next = clampLauncher({
      x: event.clientX - drag.offsetX,
      y: event.clientY - drag.offsetY,
    })
    if (
      Math.abs(next.x - position.x) > DRAG_THRESHOLD ||
      Math.abs(next.y - position.y) > DRAG_THRESHOLD
    ) {
      drag.moved = true
    }
    if (drag.moved) setPosition(next)
  }

  const handlePointerEnd = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    if (typeof event.currentTarget.releasePointerCapture === 'function') {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    if (!drag.moved) return
    suppressClickRef.current = true
    persist(position)
  }

  if (status?.assistant_enabled !== true) return null

  return (
    <>
      <Button
        ref={launcher}
        size='icon'
        className='fixed z-40 size-12 cursor-grab touch-none rounded-full shadow-lg active:cursor-grabbing print:hidden'
        style={{ left: position.x, top: position.y }}
        aria-label={t('AI Assistant')}
        aria-expanded={open}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onClick={() => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false
            return
          }
          if (open) close()
          else setOpen(true)
        }}
      >
        <MessageCircle className='size-5' aria-hidden='true' />
      </Button>
      {open && (
        <Suspense
          fallback={
            <div
              role='status'
              className='bg-background fixed right-6 bottom-24 z-[75] rounded-lg border px-4 py-3 shadow-lg'
            >
              <LoadingState inline size='sm' message={t('Loading...')} />
            </div>
          }
        >
          <AssistantPanel
            key={`${userId ?? 'guest'}:${sessionId ?? ''}`}
            onClose={close}
            writeEnabled={status.assistant_write_enabled === true}
            defaultPosition={panelPosition(position)}
          />
        </Suspense>
      )}
    </>
  )
}
