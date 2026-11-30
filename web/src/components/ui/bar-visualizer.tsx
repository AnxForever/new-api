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
// BarVisualizer from ElevenLabs UI (https://ui.elevenlabs.io, MIT).
import {
  forwardRef,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
} from 'react'

import { cn } from '@/lib/utils'

export type AgentState =
  | 'connecting'
  | 'initializing'
  | 'listening'
  | 'speaking'
  | 'thinking'

function generateConnectingSequenceBar(columns: number): number[][] {
  const seq: number[][] = []
  for (let x = 0; x < columns; x += 1) {
    seq.push([x, columns - 1 - x])
  }
  return seq
}

function generateListeningSequenceBar(columns: number): number[][] {
  const center = Math.floor(columns / 2)
  const noIndex = -1
  return [[center], [noIndex]]
}

function useBarAnimator(
  state: AgentState | undefined,
  columns: number,
  interval: number
): number[] {
  const indexRef = useRef(0)
  const [currentFrame, setCurrentFrame] = useState<number[]>([])
  const animationFrameId = useRef<number | null>(null)

  const sequence = useMemo(() => {
    if (state === 'thinking' || state === 'listening') {
      return generateListeningSequenceBar(columns)
    }
    if (state === 'connecting' || state === 'initializing') {
      return generateConnectingSequenceBar(columns)
    }
    if (state === undefined || state === 'speaking') {
      return [new Array(columns).fill(0).map((_, idx) => idx)]
    }
    return [[]]
  }, [state, columns])

  useEffect(() => {
    indexRef.current = 0
    setCurrentFrame(sequence[0] || [])
  }, [sequence])

  useEffect(() => {
    let startTime = performance.now()
    const animate = (time: DOMHighResTimeStamp) => {
      if (time - startTime >= interval) {
        indexRef.current = (indexRef.current + 1) % sequence.length
        setCurrentFrame(sequence[indexRef.current] || [])
        startTime = time
      }
      animationFrameId.current = requestAnimationFrame(animate)
    }
    animationFrameId.current = requestAnimationFrame(animate)
    return () => {
      if (animationFrameId.current !== null) {
        cancelAnimationFrame(animationFrameId.current)
      }
    }
  }, [interval, sequence])

  return currentFrame
}

export interface BarVisualizerProps extends HTMLAttributes<HTMLDivElement> {
  state?: AgentState
  barCount?: number
  minHeight?: number
  maxHeight?: number
  demo?: boolean
  centerAlign?: boolean
}

const Bar = memo<{
  heightPct: number
  isHighlighted: boolean
  state?: AgentState
}>(function Bar(props) {
  return (
    <div
      data-highlighted={props.isHighlighted}
      className={cn(
        'max-w-[12px] min-w-[6px] flex-1 rounded-full transition-all duration-150',
        'bg-border data-[highlighted=true]:bg-primary',
        props.state === 'speaking' && 'bg-primary',
        props.state === 'thinking' && props.isHighlighted && 'animate-pulse'
      )}
      style={{
        height: `${props.heightPct}%`,
        animationDuration: props.state === 'thinking' ? '300ms' : undefined,
      }}
    />
  )
})

const BarVisualizerComponent = forwardRef<HTMLDivElement, BarVisualizerProps>(
  function BarVisualizerComponent(
    {
      state,
      barCount = 15,
      minHeight = 20,
      maxHeight = 100,
      demo = false,
      centerAlign = false,
      className,
      style,
      ...props
    },
    ref
  ) {
    const fakeVolumeBandsRef = useRef<number[]>(new Array(barCount).fill(0.2))
    const [fakeVolumeBands, setFakeVolumeBands] = useState<number[]>(() =>
      new Array(barCount).fill(0.2)
    )
    const fakeAnimationRef = useRef<number | undefined>(undefined)

    useEffect(() => {
      if (!demo) return
      if (state !== 'speaking' && state !== 'listening') {
        const bands = new Array(barCount).fill(0.2)
        fakeVolumeBandsRef.current = bands
        setFakeVolumeBands(bands)
        return
      }

      let lastUpdate = 0
      const updateInterval = 60
      const startTime = Date.now() / 1000

      const updateFakeVolume = (timestamp: number) => {
        if (timestamp - lastUpdate >= updateInterval) {
          const time = Date.now() / 1000 - startTime
          const newBands = new Array<number>(barCount)
          for (let i = 0; i < barCount; i += 1) {
            const waveOffset = i * 0.5
            const baseVolume = Math.sin(time * 2.4 + waveOffset) * 0.3 + 0.5
            const harmonic = Math.cos(time * 4.1 + i * 0.9) * 0.18
            newBands[i] = Math.max(0.12, Math.min(1, baseVolume + harmonic))
          }
          fakeVolumeBandsRef.current = newBands
          setFakeVolumeBands(newBands)
          lastUpdate = timestamp
        }
        fakeAnimationRef.current = requestAnimationFrame(updateFakeVolume)
      }

      fakeAnimationRef.current = requestAnimationFrame(updateFakeVolume)
      return () => {
        if (fakeAnimationRef.current !== undefined) {
          cancelAnimationFrame(fakeAnimationRef.current)
        }
      }
    }, [demo, state, barCount])

    let interval = 1000
    if (state === 'connecting') {
      interval = 2000 / barCount
    } else if (state === 'thinking') {
      interval = 150
    } else if (state === 'listening') {
      interval = 500
    }
    const highlightedIndices = useBarAnimator(state, barCount, interval)

    return (
      <div
        ref={ref}
        data-state={state}
        className={cn(
          'bg-muted/60 relative flex h-24 w-full justify-center gap-1.5 overflow-hidden rounded-xl p-3',
          centerAlign ? 'items-center' : 'items-end',
          className
        )}
        style={style}
        {...props}
      >
        {fakeVolumeBands.map((volume, index) => {
          const heightPct = Math.min(
            maxHeight,
            Math.max(minHeight, volume * 100 + 5)
          )
          const isHighlighted = highlightedIndices.includes(index)
          return (
            <Bar
              key={index}
              heightPct={heightPct}
              isHighlighted={isHighlighted}
              state={state}
            />
          )
        })}
      </div>
    )
  }
)

export const BarVisualizer = memo(BarVisualizerComponent)
