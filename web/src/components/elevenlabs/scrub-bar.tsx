/*!
 * Adapted from ElevenLabs UI at 1909af6b522dc97f2ec8f49230be2e9a1a7f6e7e.
 * apps/www/registry/elevenlabs-ui/ui/scrub-bar.tsx
 * MIT License
 * Copyright (c) 2025 Eleven Labs Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
'use client'

import {
  createContext,
  useContext,
  useRef,
  type ComponentProps,
  type HTMLAttributes,
  type KeyboardEvent,
  type PointerEvent,
} from 'react'

import { Progress } from '@/components/ui/progress'
import { cn } from '@/lib/utils'

function formatTimestamp(value: number) {
  if (!Number.isFinite(value) || value < 0) return '0:00'
  const totalSeconds = Math.floor(value)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}:${seconds.toString().padStart(2, '0')}`
}

interface ScrubBarContextValue {
  duration: number
  value: number
  progress: number
  onScrub?: (time: number) => void
  onScrubStart?: () => void
  onScrubEnd?: () => void
}

const ScrubBarContext = createContext<ScrubBarContextValue | null>(null)

function useScrubBarContext() {
  const context = useContext(ScrubBarContext)
  if (!context) throw new Error('ScrubBarContainer is required')
  return context
}

type ScrubBarContainerProps = Omit<ScrubBarContextValue, 'progress'> &
  HTMLAttributes<HTMLDivElement>

export function ScrubBarContainer({
  duration,
  value,
  onScrub,
  onScrubStart,
  onScrubEnd,
  children,
  className,
  ...props
}: ScrubBarContainerProps) {
  const max = Number.isFinite(duration) ? Math.max(0, duration) : 0
  const time = Number.isFinite(value) ? Math.min(Math.max(value, 0), max) : 0

  return (
    <ScrubBarContext.Provider
      value={{
        duration: max,
        value: time,
        progress: max > 0 ? (time / max) * 100 : 0,
        onScrub,
        onScrubStart,
        onScrubEnd,
      }}
    >
      <div
        data-slot='scrub-bar-root'
        className={cn('flex w-full items-center', className)}
        {...props}
      >
        {children}
      </div>
    </ScrubBarContext.Provider>
  )
}

export function ScrubBarTrack({
  className,
  children,
  onKeyDown,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onLostPointerCapture,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  const { duration, onScrub, onScrubStart, onScrubEnd, value } =
    useScrubBarContext()
  const activePointer = useRef<number | null>(null)
  const canScrub = duration > 0 && Boolean(onScrub)

  function timeFromPointer(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = (event.clientX - rect.left) / rect.width
    return duration * Math.min(Math.max(ratio, 0), 1)
  }

  function finishScrubbing(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerId !== activePointer.current) return
    activePointer.current = null
    onScrubEnd?.()
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    onKeyDown?.(event)
    if (!canScrub || event.defaultPrevented || activePointer.current !== null) {
      return
    }

    let time: number
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowDown':
        time = value - 5
        break
      case 'ArrowRight':
      case 'ArrowUp':
        time = value + 5
        break
      case 'Home':
        time = 0
        break
      case 'End':
        time = duration
        break
      default:
        return
    }

    event.preventDefault()
    onScrubStart?.()
    onScrub?.(Math.min(Math.max(time, 0), duration))
    onScrubEnd?.()
  }

  return (
    <div
      {...props}
      data-slot='scrub-bar-track'
      dir='ltr'
      className={cn(
        'bg-secondary focus-visible:ring-ring relative h-2 w-full grow touch-none rounded-full transition-none outline-none select-none focus-visible:ring-2',
        canScrub && 'cursor-pointer',
        className
      )}
      role='slider'
      tabIndex={canScrub ? (props.tabIndex ?? 0) : -1}
      aria-disabled={!canScrub}
      aria-valuemin={0}
      aria-valuemax={duration}
      aria-valuenow={value}
      aria-valuetext={formatTimestamp(value)}
      onKeyDown={handleKeyDown}
      onPointerDown={(event) => {
        onPointerDown?.(event)
        if (
          event.defaultPrevented ||
          !canScrub ||
          event.button !== 0 ||
          activePointer.current !== null
        ) {
          return
        }
        const time = timeFromPointer(event)
        if (time === undefined) return
        event.preventDefault()
        activePointer.current = event.pointerId
        event.currentTarget.focus()
        event.currentTarget.setPointerCapture?.(event.pointerId)
        onScrubStart?.()
        onScrub?.(time)
      }}
      onPointerMove={(event) => {
        onPointerMove?.(event)
        if (activePointer.current !== event.pointerId) return
        const time = timeFromPointer(event)
        if (time !== undefined) onScrub?.(time)
      }}
      onPointerUp={(event) => {
        onPointerUp?.(event)
        finishScrubbing(event)
      }}
      onPointerCancel={(event) => {
        onPointerCancel?.(event)
        finishScrubbing(event)
      }}
      onLostPointerCapture={(event) => {
        onLostPointerCapture?.(event)
        finishScrubbing(event)
      }}
    >
      {children}
    </div>
  )
}

export function ScrubBarProgress({
  className,
  ...props
}: Omit<ComponentProps<typeof Progress>, 'value'>) {
  const { progress } = useScrubBarContext()

  return (
    <Progress
      data-slot='scrub-bar-progress'
      value={progress}
      aria-hidden='true'
      className={cn(
        'pointer-events-none absolute inset-0 gap-0 [&>[data-slot=progress-track]]:h-full [&>[data-slot=progress-track]]:bg-transparent [&_[data-slot=progress-indicator]]:transition-none',
        className
      )}
      {...props}
    />
  )
}

export function ScrubBarThumb({
  className,
  children,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  const { progress } = useScrubBarContext()

  return (
    <div
      data-slot='scrub-bar-thumb'
      className={cn(
        'bg-primary pointer-events-none absolute top-1/2 block size-4 -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors',
        className
      )}
      style={{ left: `${progress}%` }}
      {...props}
    >
      {children}
    </div>
  )
}

interface ScrubBarTimeLabelProps extends HTMLAttributes<HTMLSpanElement> {
  time: number
  format?: (time: number) => string
}

export function ScrubBarTimeLabel({
  className,
  time,
  format = formatTimestamp,
  ...props
}: ScrubBarTimeLabelProps) {
  return (
    <span
      data-slot='scrub-bar-time-label'
      className={cn('tabular-nums', className)}
      {...props}
    >
      {format(time)}
    </span>
  )
}
