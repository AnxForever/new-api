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
import {
  type ComponentProps,
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useRef,
  useState,
} from 'react'

import { cn } from '@/lib/utils'

/**
 * Canvas waveform and scrubber. API and behaviour follow ElevenLabs UI's
 * waveform components (MIT); the drawing and pointer handling are local so the
 * page does not pull a second slider/button stack into the app.
 */
export interface WaveformProps extends Omit<ComponentProps<'canvas'>, 'data'> {
  data: number[]
  height?: number | string
  barWidth?: number
  barGap?: number
  barRadius?: number
  barColor?: string
  fadeEdges?: boolean
  fadeWidth?: number
  onBarClick?: (index: number, value: number) => void
}

interface DrawOptions {
  barWidth: number
  barGap: number
  barRadius: number
  barColor: string
  fadeEdges: boolean
  fadeWidth: number
}

function drawWaveform(
  canvas: HTMLCanvasElement,
  data: number[],
  options: DrawOptions
) {
  const rect = canvas.getBoundingClientRect()
  const width = Math.max(1, Math.round(rect.width))
  const height = Math.max(1, Math.round(rect.height))
  const ratio = window.devicePixelRatio || 1
  if (canvas.width !== width * ratio || canvas.height !== height * ratio) {
    canvas.width = width * ratio
    canvas.height = height * ratio
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, width, height)

  const step = options.barWidth + options.barGap
  const count = Math.max(1, Math.floor(width / step))
  const values =
    data.length === 0
      ? new Array<number>(count).fill(0.08)
      : Array.from({ length: count }, (_, index) => {
          const from = Math.floor((index / count) * data.length)
          const to = Math.max(
            from + 1,
            Math.floor(((index + 1) / count) * data.length)
          )
          let peak = 0
          for (let i = from; i < to && i < data.length; i += 1) {
            peak = Math.max(peak, data[i] ?? 0)
          }
          return Math.max(0.04, Math.min(1, peak))
        })

  ctx.fillStyle = options.barColor
  const middle = height / 2
  values.forEach((value, index) => {
    const barHeight = Math.max(2, value * height * 0.9)
    const x = index * step
    const y = middle - barHeight / 2
    ctx.beginPath()
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x, y, options.barWidth, barHeight, options.barRadius)
    } else {
      ctx.rect(x, y, options.barWidth, barHeight)
    }
    ctx.fill()
  })

  if (options.fadeEdges && width > options.fadeWidth * 2) {
    const gradient = ctx.createLinearGradient(0, 0, width, 0)
    gradient.addColorStop(0, 'rgba(0,0,0,0)')
    gradient.addColorStop(
      Math.min(0.49, options.fadeWidth / width),
      'rgba(0,0,0,1)'
    )
    gradient.addColorStop(
      Math.max(0.51, 1 - options.fadeWidth / width),
      'rgba(0,0,0,1)'
    )
    gradient.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.globalCompositeOperation = 'destination-in'
    ctx.fillStyle = gradient
    ctx.fillRect(0, 0, width, height)
    ctx.globalCompositeOperation = 'source-over'
  }
}

export function Waveform(props: WaveformProps) {
  const {
    data,
    height = 96,
    barWidth = 3,
    barGap = 2,
    barRadius = 2,
    barColor,
    fadeEdges = true,
    fadeWidth = 24,
    onBarClick,
    className,
    onClick,
    style,
    ...rest
  } = props
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const paint = () => {
      drawWaveform(canvas, data, {
        barWidth,
        barGap,
        barRadius,
        barColor: barColor || getComputedStyle(canvas).color || 'currentColor',
        fadeEdges,
        fadeWidth,
      })
    }
    paint()
    const observer = new ResizeObserver(paint)
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [data, barWidth, barGap, barRadius, barColor, fadeEdges, fadeWidth])

  return (
    <canvas
      ref={canvasRef}
      className={cn('block w-full', className)}
      style={{ height }}
      onClick={(event) => {
        onClick?.(event)
        if (!onBarClick) return
        const rect = event.currentTarget.getBoundingClientRect()
        const step = barWidth + barGap
        const count = Math.max(1, Math.floor(rect.width / step))
        const index = Math.max(
          0,
          Math.min(Math.floor((event.clientX - rect.left) / step), count - 1)
        )
        const dataIndex = Math.min(
          data.length - 1,
          Math.floor((index / count) * data.length)
        )
        onBarClick(index, data[dataIndex] ?? 0)
      }}
      {...rest}
    />
  )
}

export interface AudioScrubberProps extends WaveformProps {
  currentTime: number
  duration: number
  onSeek?: (time: number) => void
  showHandle?: boolean
}

export function AudioScrubber(props: AudioScrubberProps) {
  const {
    currentTime,
    duration,
    onSeek,
    showHandle = true,
    className,
    ...waveformProps
  } = props
  const trackRef = useRef<HTMLDivElement>(null)
  const [dragging, setDragging] = useState(false)
  const progress =
    duration > 0 ? Math.min(1, Math.max(0, currentTime / duration)) : 0

  const seekTo = (clientX: number) => {
    const track = trackRef.current
    if (!track || !onSeek || duration <= 0) return
    const rect = track.getBoundingClientRect()
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
    onSeek(ratio * duration)
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!onSeek || duration <= 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    setDragging(true)
    seekTo(event.clientX)
  }
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (dragging) seekTo(event.clientX)
  }
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    setDragging(false)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!onSeek || duration <= 0) return
    const step = event.shiftKey ? 5 : 1
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      onSeek(Math.max(0, currentTime - step))
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      onSeek(Math.min(duration, currentTime + step))
    } else if (event.key === 'Home') {
      event.preventDefault()
      onSeek(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      onSeek(duration)
    }
  }

  return (
    <div
      ref={trackRef}
      role='slider'
      tabIndex={0}
      aria-valuemin={0}
      aria-valuemax={Math.max(0, Math.round(duration))}
      aria-valuenow={Math.max(0, Math.round(currentTime))}
      aria-label={waveformProps['aria-label'] ?? 'Audio position'}
      className={cn(
        'relative cursor-pointer touch-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
        className
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={onKeyDown}
    >
      <Waveform {...waveformProps} />
      <div
        aria-hidden='true'
        className='bg-primary/15 pointer-events-none absolute inset-y-0 left-0'
        style={{ width: `${progress * 100}%` }}
      />
      {showHandle ? (
        <div
          aria-hidden='true'
          className='bg-primary pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2'
          style={{ left: `${progress * 100}%` }}
        />
      ) : null}
    </div>
  )
}

export interface MicrophoneWaveformProps extends Omit<
  WaveformProps,
  'data' | 'onError'
> {
  active: boolean
  /** Reuse the recorder's stream; without it the component asks for its own. */
  stream?: MediaStream | null
  barCount?: number
  updateRate?: number
  sensitivity?: number
  onError?: (error: Error) => void
}

export function MicrophoneWaveform(props: MicrophoneWaveformProps) {
  const {
    active,
    stream,
    barCount = 48,
    updateRate = 50,
    sensitivity = 1.5,
    onError,
    ...waveformProps
  } = props
  const [data, setData] = useState<number[]>([])
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError

  useEffect(() => {
    if (!active) {
      setData([])
      return
    }
    let disposed = false
    let context: AudioContext | null = null
    let source: MediaStreamAudioSourceNode | null = null
    let ownStream: MediaStream | null = null
    let timer: number | undefined

    const run = async () => {
      const input =
        stream ??
        (ownStream = await navigator.mediaDevices.getUserMedia({
          audio: true,
        }))
      if (disposed) return
      context = new AudioContext()
      source = context.createMediaStreamSource(input)
      const analyser = context.createAnalyser()
      analyser.fftSize = 256
      source.connect(analyser)
      const buffer = new Uint8Array(analyser.frequencyBinCount)
      timer = window.setInterval(() => {
        analyser.getByteFrequencyData(buffer)
        let total = 0
        for (const value of buffer) total += value
        const average = buffer.length ? total / buffer.length : 0
        const next = Math.min(1, (average / 128) * sensitivity)
        setData((previous) => [...previous.slice(-(barCount - 1)), next])
      }, updateRate)
    }

    run().catch((error: unknown) => {
      onErrorRef.current?.(
        error instanceof Error ? error : new Error(String(error))
      )
    })

    return () => {
      disposed = true
      if (timer) window.clearInterval(timer)
      source?.disconnect()
      ownStream?.getTracks().forEach((track) => track.stop())
      void context?.close()
    }
  }, [active, stream, barCount, updateRate, sensitivity])

  return <Waveform data={data} {...waveformProps} />
}
