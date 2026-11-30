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
import { Check, Loader2, Pause, Play, Settings } from 'lucide-react'
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Slider } from '@/components/ui/slider'
import { cn } from '@/lib/utils'

/**
 * Small audio player modelled on ElevenLabs UI's audio-player API (MIT). It
 * uses the project's Button and Slider so the app keeps one control stack.
 */
export interface AudioPlayerItem<TData = unknown> {
  id: string | number
  src: string
  data?: TData
}

interface AudioPlayerContextValue {
  activeItem: AudioPlayerItem | null
  currentTime: number
  duration: number
  isPlaying: boolean
  isBuffering: boolean
  playbackRate: number
  playItem: (item: AudioPlayerItem) => void
  stop: () => void
  toggle: (item?: AudioPlayerItem) => void
  play: () => Promise<void>
  pause: () => void
  seek: (time: number) => void
  setPlaybackRate: (rate: number) => void
  isItemActive: (id: string | number) => boolean
}

const AudioPlayerContext = createContext<AudioPlayerContextValue | null>(null)

export function formatAudioTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const whole = Math.floor(seconds)
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

export function AudioPlayerProvider({ children }: { children: ReactNode }) {
  const audioRef = useRef<HTMLAudioElement>(null)
  const [activeItem, setActiveItem] = useState<AudioPlayerItem | null>(null)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [isPlaying, setIsPlaying] = useState(false)
  const [isBuffering, setIsBuffering] = useState(false)
  const [playbackRate, setPlaybackRateState] = useState(1)

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    const onTime = () => setCurrentTime(audio.currentTime)
    const onDuration = () =>
      setDuration(Number.isFinite(audio.duration) ? audio.duration : 0)
    const onPlay = () => {
      setIsPlaying(true)
      setIsBuffering(false)
    }
    const onPause = () => setIsPlaying(false)
    const onWaiting = () => setIsBuffering(true)
    const onPlaying = () => setIsBuffering(false)
    const onEnded = () => setIsPlaying(false)
    const onError = () => {
      setIsPlaying(false)
      setIsBuffering(false)
      setDuration(0)
    }
    audio.addEventListener('timeupdate', onTime)
    audio.addEventListener('durationchange', onDuration)
    audio.addEventListener('loadedmetadata', onDuration)
    audio.addEventListener('play', onPlay)
    audio.addEventListener('pause', onPause)
    audio.addEventListener('waiting', onWaiting)
    audio.addEventListener('playing', onPlaying)
    audio.addEventListener('ended', onEnded)
    audio.addEventListener('error', onError)
    return () => {
      audio.removeEventListener('timeupdate', onTime)
      audio.removeEventListener('durationchange', onDuration)
      audio.removeEventListener('loadedmetadata', onDuration)
      audio.removeEventListener('play', onPlay)
      audio.removeEventListener('pause', onPause)
      audio.removeEventListener('waiting', onWaiting)
      audio.removeEventListener('playing', onPlaying)
      audio.removeEventListener('ended', onEnded)
      audio.removeEventListener('error', onError)
    }
  }, [])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    if (!activeItem) {
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
      setCurrentTime(0)
      setDuration(0)
      return
    }
    if (audio.getAttribute('src') !== activeItem.src) {
      audio.src = activeItem.src
      audio.load()
      setCurrentTime(0)
      setDuration(0)
    }
  }, [activeItem])

  const play = async () => {
    const audio = audioRef.current
    if (!audio || !activeItem) return
    audio.playbackRate = playbackRate
    try {
      await audio.play()
    } catch {
      setIsPlaying(false)
    }
  }

  const pause = () => audioRef.current?.pause()

  const stop = () => {
    setActiveItem(null)
    setIsPlaying(false)
    setIsBuffering(false)
  }

  const playItem = (item: AudioPlayerItem) => {
    const audio = audioRef.current
    if (!audio) return
    setActiveItem(item)
    if (audio.getAttribute('src') !== item.src) {
      audio.src = item.src
      audio.load()
      setCurrentTime(0)
      setDuration(0)
    }
    audio.currentTime = 0
    audio.playbackRate = playbackRate
    void audio.play().catch(() => setIsPlaying(false))
  }

  const toggle = (item?: AudioPlayerItem) => {
    if (item && !(activeItem && activeItem.id === item.id)) {
      playItem(item)
      return
    }
    if (isPlaying) pause()
    else void play()
  }

  const seek = (time: number) => {
    const audio = audioRef.current
    if (!audio || !Number.isFinite(time)) return
    audio.currentTime = Math.max(0, Math.min(duration || time, time))
    setCurrentTime(audio.currentTime)
  }

  const setPlaybackRate = (rate: number) => {
    setPlaybackRateState(rate)
    if (audioRef.current) audioRef.current.playbackRate = rate
  }

  return (
    <AudioPlayerContext.Provider
      value={{
        activeItem,
        currentTime,
        duration,
        isPlaying,
        isBuffering,
        playbackRate,
        playItem,
        stop,
        toggle,
        play,
        pause,
        seek,
        setPlaybackRate,
        isItemActive: (id) => activeItem?.id === id,
      }}
    >
      {children}
      <audio ref={audioRef} preload='metadata' className='hidden' />
    </AudioPlayerContext.Provider>
  )
}

export function useAudioPlayer(): AudioPlayerContextValue {
  const context = useContext(AudioPlayerContext)
  if (!context) {
    throw new Error('useAudioPlayer must be used inside AudioPlayerProvider')
  }
  return context
}

export function AudioPlayerButton({
  item,
  className,
  playLabel = 'Play',
  pauseLabel = 'Pause',
  ...props
}: ComponentProps<typeof Button> & {
  item?: AudioPlayerItem
  playLabel?: string
  pauseLabel?: string
}) {
  const { isPlaying, isBuffering, isItemActive, toggle } = useAudioPlayer()
  const active = item ? isItemActive(item.id) : true
  const playing = active && isPlaying
  return (
    <Button
      type='button'
      variant='outline'
      size='icon'
      className={cn('shrink-0', className)}
      aria-label={playing ? pauseLabel : playLabel}
      onClick={() => toggle(item)}
      {...props}
    >
      {isBuffering && playing ? (
        <Loader2 className='size-4 animate-spin' aria-hidden='true' />
      ) : playing ? (
        <Pause className='size-4' aria-hidden='true' />
      ) : (
        <Play className='size-4' aria-hidden='true' />
      )}
    </Button>
  )
}

export function AudioPlayerProgress({
  className,
  item,
}: {
  className?: string
  item?: AudioPlayerItem
}) {
  const { currentTime, duration, isItemActive, seek } = useAudioPlayer()
  const active = item ? isItemActive(item.id) : true
  const effectiveDuration = active ? duration : 0
  const effectiveTime = active ? Math.min(currentTime, duration || 0) : 0
  return (
    <Slider
      className={cn('w-full', className)}
      value={[effectiveTime]}
      min={0}
      max={effectiveDuration > 0 ? effectiveDuration : 1}
      step={0.1}
      disabled={effectiveDuration <= 0}
      onValueChange={(value) => {
        if (!active) return
        const next = Array.isArray(value) ? value[0] : value
        if (typeof next === 'number') seek(next)
      }}
    />
  )
}

export function AudioPlayerTime({
  className,
  item,
}: {
  className?: string
  item?: AudioPlayerItem
}) {
  const { currentTime, isItemActive } = useAudioPlayer()
  const active = item ? isItemActive(item.id) : true
  return (
    <span
      className={cn('text-muted-foreground text-xs tabular-nums', className)}
    >
      {formatAudioTime(active ? currentTime : 0)}
    </span>
  )
}

export function AudioPlayerDuration({
  className,
  item,
}: {
  className?: string
  item?: AudioPlayerItem
}) {
  const { duration, isItemActive } = useAudioPlayer()
  const active = item ? isItemActive(item.id) : true
  return (
    <span
      className={cn('text-muted-foreground text-xs tabular-nums', className)}
    >
      {active && duration > 0 ? formatAudioTime(duration) : '--:--'}
    </span>
  )
}

const PLAYBACK_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const

export function AudioPlayerSpeed({
  speeds = PLAYBACK_SPEEDS,
  className,
  label = 'Playback speed',
  normalLabel = 'Normal',
  variant = 'ghost',
  size = 'icon-sm',
  ...props
}: ComponentProps<typeof Button> & {
  speeds?: readonly number[]
  label?: string
  normalLabel?: string
}) {
  const { playbackRate, setPlaybackRate } = useAudioPlayer()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type='button'
            variant={variant}
            size={size}
            className={cn('text-muted-foreground hover:text-foreground shrink-0', className)}
            aria-label={label}
            {...props}
          />
        }
      >
        {playbackRate === 1 ? (
          <Settings className='size-4' aria-hidden='true' />
        ) : (
          <span className='font-mono text-[11px] font-medium tabular-nums'>
            {playbackRate}x
          </span>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align='end' className='min-w-[120px]'>
        {speeds.map((speed) => (
          <DropdownMenuItem
            key={speed}
            onClick={() => setPlaybackRate(speed)}
            className='flex items-center justify-between'
          >
            <span className={speed === 1 ? '' : 'font-mono tabular-nums'}>
              {speed === 1 ? normalLabel : `${speed}x`}
            </span>
            {playbackRate === speed ? (
              <Check className='size-3.5' aria-hidden='true' />
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
