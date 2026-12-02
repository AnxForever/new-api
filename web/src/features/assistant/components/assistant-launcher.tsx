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
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'

import { LoadingState } from '@/components/loading-state'
import { Button } from '@/components/ui/button'
import { statusQueryOptions } from '@/lib/status-query'
import { useAuthStore } from '@/stores/auth-store'

const AssistantPanel = lazy(() => import('./assistant-panel'))

/** Remember where the user placed the floating launcher. */
const LAUNCHER_STORAGE_KEY = 'floating-window:assistant-launcher'
const LAUNCHER_SIZE = 48
const LAUNCHER_MARGIN = 8
const LAUNCHER_DEFAULT_INSET = 24
/** Tailwind's `sm`: below this the launcher behaves like a phone floating action. */
const MOBILE_LAUNCHER_WIDTH = 640
/** Movement past this many pixels is a drag, not a click. */
const DRAG_THRESHOLD = 4

type LauncherPosition = { x: number; y: number }

/** Positions the button on its own compositor layer instead of reflowing. */
function translate(position: LauncherPosition) {
  return `translate3d(${position.x}px, ${position.y}px, 0)`
}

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

/**
 * On a phone, after a drag the button hugs the nearer screen edge. A launcher
 * parked in the middle of the reading column is exactly the thing that
 * "blocks" a phone user: it sits on top of whatever they wanted to tap next.
 * Wider screens keep free placement — a trackpad does not land on it by
 * accident, and people park it deliberately.
 */
function snapToEdge(position: LauncherPosition): LauncherPosition {
  const clamped = clampLauncher(position)
  if (window.innerWidth >= MOBILE_LAUNCHER_WIDTH) return clamped
  const nearLeft = clamped.x + LAUNCHER_SIZE / 2 < window.innerWidth / 2
  return clampLauncher({
    x: nearLeft
      ? LAUNCHER_MARGIN
      : window.innerWidth - LAUNCHER_SIZE - LAUNCHER_MARGIN,
    y: clamped.y,
  })
}

/**
 * The home indicator and rounded corners sit inside the layout viewport on
 * phones, so a fixed 24px inset can park the button half under them.
 */
function safeAreaInset(): number {
  try {
    const probe = document.createElement('div')
    probe.style.cssText =
      'position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;' +
      'padding:env(safe-area-inset-bottom,0px) env(safe-area-inset-right,0px) 0 0'
    document.body.appendChild(probe)
    const style = window.getComputedStyle(probe)
    const bottom = Number.parseFloat(style.paddingTop) || 0
    const right = Number.parseFloat(style.paddingRight) || 0
    probe.remove()
    return Math.max(bottom, right)
  } catch {
    return 0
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
  const inset = LAUNCHER_DEFAULT_INSET + safeAreaInset()
  return {
    x: window.innerWidth - LAUNCHER_SIZE - inset,
    y: window.innerHeight - LAUNCHER_SIZE - inset,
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

function FloatingAssistantTrigger(props: {
  launcherRef: RefObject<HTMLButtonElement | null>
  open: boolean
  label: string
  onToggle: (anchor: LauncherPosition) => void
}) {
  const launcher = props.launcherRef
  const [position, setPosition] = useState<LauncherPosition>(() =>
    clampLauncher(readLauncherPosition() ?? defaultLauncherPosition())
  )
  const dragRef = useRef<{
    pointerId: number
    offsetX: number
    offsetY: number
    moved: boolean
    latest: LauncherPosition
  } | null>(null)
  const frameRef = useRef(0)
  /** Set when a drag ended, so the click that follows does not open the panel. */
  const suppressClickRef = useRef(false)
  /**
   * A finger that lands on the launcher while flicking the page meant to
   * scroll, not to grab the button. While the page moves the button lets the
   * gesture through and dims; it also steps aside when a text field has focus
   * and the on-screen keyboard would otherwise sit under it.
   */
  const [passThrough, setPassThrough] = useState(false)
  const [typing, setTyping] = useState(false)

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

  // Cancel a queued frame if the launcher unmounts mid-drag.
  useEffect(() => () => cancelAnimationFrame(frameRef.current), [])

  // A phone flick often starts on the bottom-right corner, which is where this
  // button lives. Ignoring pointer events while the page scrolls turns that
  // gesture back into a scroll instead of a drag of the launcher.
  useEffect(() => {
    let idle = 0
    const onScroll = () => {
      if (dragRef.current) return
      setPassThrough(true)
      window.clearTimeout(idle)
      idle = window.setTimeout(() => setPassThrough(false), 600)
    }
    // Capture: scroll events from inner containers do not bubble to document.
    document.addEventListener('scroll', onScroll, {
      passive: true,
      capture: true,
    })
    return () => {
      document.removeEventListener('scroll', onScroll, { capture: true })
      window.clearTimeout(idle)
    }
  }, [])

  // With a keyboard up there is no useful place for a floating button, and it
  // tends to land on the field being edited or on the keyboard itself.
  useEffect(() => {
    const isTextEntry = (element: Element | null) =>
      element instanceof HTMLElement &&
      (element.tagName === 'INPUT' ||
        element.tagName === 'TEXTAREA' ||
        element.isContentEditable)
    const update = () => setTyping(isTextEntry(document.activeElement))
    // focusout fires before activeElement has moved on; read it next tick.
    const onFocusOut = () => window.setTimeout(update, 0)
    document.addEventListener('focusin', update)
    document.addEventListener('focusout', onFocusOut)
    return () => {
      document.removeEventListener('focusin', update)
      document.removeEventListener('focusout', onFocusOut)
    }
  }, [])

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return
    // A fresh press starts a fresh interaction, so any leftover suppression
    // from an earlier drag is stale by now.
    suppressClickRef.current = false
    setPassThrough(false)
    dragRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX - position.x,
      offsetY: event.clientY - position.y,
      moved: false,
      latest: position,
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
      !drag.moved &&
      Math.abs(next.x - position.x) <= DRAG_THRESHOLD &&
      Math.abs(next.y - position.y) <= DRAG_THRESHOLD
    ) {
      return
    }
    drag.moved = true
    drag.latest = next
    // Pointer events can outrun the frame rate; coalesce them so the icon moves
    // once per frame instead of re-rendering React on every sample.
    if (frameRef.current) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0
      const active = dragRef.current
      if (!active) return
      if (launcher.current) {
        launcher.current.style.transform = translate(active.latest)
      }
      setPosition(active.latest)
    })
  }

  const handlePointerEnd = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    cancelAnimationFrame(frameRef.current)
    frameRef.current = 0
    if (typeof event.currentTarget.releasePointerCapture === 'function') {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    if (!drag.moved) return
    suppressClickRef.current = true
    const settled = snapToEdge(drag.latest)
    setPosition(settled)
    persist(settled)
  }

  return (
    <Button
      ref={launcher}
      type='button'
      size='icon'
      className={[
        // `transition-none` keeps the button in sync with the cursor.
        'fixed top-0 left-0 z-40 size-12 cursor-grab touch-none rounded-full shadow-lg transition-none will-change-transform active:cursor-grabbing print:hidden',
        typing ? 'invisible' : '',
        !typing && passThrough ? 'pointer-events-none opacity-40' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{ transform: translate(position) }}
      aria-label={props.label}
      aria-expanded={props.open}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onClick={() => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false
          return
        }
        props.onToggle(panelPosition(position))
      }}
    >
      <MessageCircle className='size-5' aria-hidden='true' />
    </Button>
  )
}

const AssistantHeaderTarget = createContext<
  ((target: HTMLDivElement | null) => void) | null
>(null)

export function AssistantHeaderSlot() {
  const setTarget = useContext(AssistantHeaderTarget)
  const signedIn = useAuthStore((state) => Boolean(state.auth.user))
  return setTarget && signedIn ? (
    <div ref={setTarget} className='shrink-0 empty:hidden' />
  ) : null
}

export function AssistantLauncherProvider(props: { children: ReactNode }) {
  const [headerTarget, setHeaderTarget] = useState<HTMLDivElement | null>(null)
  return (
    <AssistantHeaderTarget value={setHeaderTarget}>
      {props.children}
      <AssistantLauncher headerTarget={headerTarget} />
    </AssistantHeaderTarget>
  )
}

function AssistantLauncher(props: { headerTarget: HTMLDivElement | null }) {
  const { t } = useTranslation()
  const { data: status } = useQuery(statusQueryOptions)
  const userId = useAuthStore((state) => state.auth.user?.id)
  const sessionId = useAuthStore((state) => state.auth.session?.sid)
  const launcher = useRef<HTMLButtonElement>(null)
  const [anchor, setAnchor] = useState<LauncherPosition | null>(null)

  const close = useCallback(() => {
    setAnchor(null)
    launcher.current?.focus()
  }, [])

  if (status?.assistant_enabled !== true) return null

  const toggle = (position: LauncherPosition) => {
    if (anchor) close()
    else setAnchor(position)
  }
  const label = t('AI Assistant')

  return (
    <>
      {props.headerTarget && userId != null ? (
        createPortal(
          <Button
            ref={launcher}
            type='button'
            size='icon-sm'
            variant='ghost'
            className='print:hidden'
            aria-label={label}
            aria-expanded={Boolean(anchor)}
            title={label}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect()
              toggle({
                x: rect.right - PANEL_WIDTH,
                y: rect.bottom + PANEL_GAP,
              })
            }}
          >
            <MessageCircle aria-hidden='true' />
          </Button>,
          props.headerTarget
        )
      ) : (
        <FloatingAssistantTrigger
          launcherRef={launcher}
          open={Boolean(anchor)}
          label={label}
          onToggle={toggle}
        />
      )}
      {anchor && (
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
            defaultPosition={anchor}
          />
        </Suspense>
      )}
    </>
  )
}
