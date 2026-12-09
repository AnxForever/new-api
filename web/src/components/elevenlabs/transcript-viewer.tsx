/*!
 * Adapted from ElevenLabs UI at 1909af6b522dc97f2ec8f49230be2e9a1a7f6e7e.
 * apps/www/registry/elevenlabs-ui/ui/transcript-viewer.tsx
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

import { Pause, Play } from 'lucide-react'
import {
  createContext,
  useContext,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ComponentPropsWithRef,
  type HTMLAttributes,
} from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

import {
  ScrubBarContainer,
  ScrubBarProgress,
  ScrubBarThumb,
  ScrubBarTimeLabel,
  ScrubBarTrack,
} from './scrub-bar'

export interface TranscriptViewerSegment {
  id?: string | number
  text: string
  startTime: number
  endTime: number
}

type TranscriptViewerWordStatus = 'spoken' | 'unspoken' | 'current'

type TranscriptViewerContextValue = {
  segments: readonly TranscriptViewerSegment[]
  audioProps: ComponentPropsWithRef<'audio'>
  isPlaying: boolean
  playbackFailed: boolean
  duration: number
  currentTime: number
  togglePlayback: () => void
  seekToTime: (time: number) => void
}

const TranscriptViewerContext =
  createContext<TranscriptViewerContextValue | null>(null)

function useTranscriptViewerContext() {
  const context = useContext(TranscriptViewerContext)
  if (!context) throw new Error('TranscriptViewerContainer is required')
  return context
}

interface TranscriptViewerContainerProps extends HTMLAttributes<HTMLDivElement> {
  audioSrc: string
  segments: readonly TranscriptViewerSegment[]
}

export function TranscriptViewerContainer(
  props: TranscriptViewerContainerProps
) {
  return <TranscriptViewerSession key={props.audioSrc} {...props} />
}

function TranscriptViewerSession({
  audioSrc,
  segments,
  className,
  children,
  ...props
}: TranscriptViewerContainerProps) {
  const audioRef = useRef<HTMLAudioElement>(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [playbackFailed, setPlaybackFailed] = useState(false)
  const [duration, setDuration] = useState(0)
  const [currentTime, setCurrentTime] = useState(0)

  function updateDuration(audio: HTMLAudioElement) {
    setDuration(Number.isFinite(audio.duration) ? audio.duration : 0)
  }

  function togglePlayback() {
    const audio = audioRef.current
    if (!audio) return

    if (isPlaying) {
      audio.pause()
    } else {
      setPlaybackFailed(false)
      void audio.play().catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') return
        setPlaybackFailed(true)
      })
    }
  }

  function seekToTime(time: number) {
    const audio = audioRef.current
    if (!audio || duration <= 0) return
    audio.currentTime = Math.max(0, Math.min(time, duration))
    setCurrentTime(audio.currentTime)
  }

  const audioProps: TranscriptViewerContextValue['audioProps'] = {
    ref: audioRef,
    src: audioSrc,
    preload: 'metadata',
    controls: false,
    onLoadedMetadata: (event) => updateDuration(event.currentTarget),
    onDurationChange: (event) => updateDuration(event.currentTarget),
    onTimeUpdate: (event) => setCurrentTime(event.currentTarget.currentTime),
    onSeeked: (event) => setCurrentTime(event.currentTarget.currentTime),
    onPlay: () => {
      setPlaybackFailed(false)
      setIsPlaying(true)
    },
    onPause: () => setIsPlaying(false),
    onEnded: (event) => {
      setCurrentTime(event.currentTarget.currentTime)
      setIsPlaying(false)
    },
    onError: () => {
      setIsPlaying(false)
      setPlaybackFailed(true)
    },
  }

  return (
    <TranscriptViewerContext.Provider
      value={{
        segments,
        audioProps,
        isPlaying,
        playbackFailed,
        duration,
        currentTime,
        togglePlayback,
        seekToTime,
      }}
    >
      <div
        data-slot='transcript-viewer-root'
        className={cn('space-y-4 p-4', className)}
        {...props}
      >
        {children}
      </div>
    </TranscriptViewerContext.Provider>
  )
}

function TranscriptViewerWord(props: {
  word: TranscriptViewerSegment
  status: TranscriptViewerWordStatus
}) {
  return (
    <span
      data-slot='transcript-word'
      data-kind='cue'
      data-status={props.status}
      className={cn(
        'rounded-sm px-0.5 transition-colors',
        props.status === 'spoken' && 'text-foreground',
        props.status === 'unspoken' && 'text-muted-foreground',
        props.status === 'current' && 'bg-primary text-primary-foreground'
      )}
    >
      {props.word.text}
    </span>
  )
}

export function TranscriptViewerWords({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  const { segments, currentTime } = useTranscriptViewerContext()
  const { t } = useTranslation()

  return (
    <div
      data-slot='transcript-words'
      role='region'
      aria-label={t('Transcript')}
      className={cn('text-xl leading-relaxed whitespace-pre-wrap', className)}
      {...props}
    >
      {segments.map((segment) => {
        let status: TranscriptViewerWordStatus = 'unspoken'
        if (segment.endTime <= currentTime) status = 'spoken'
        else if (segment.startTime <= currentTime) status = 'current'
        return (
          <div
            key={
              segment.id ??
              `${segment.startTime}-${segment.endTime}-${segment.text}`
            }
          >
            <TranscriptViewerWord word={segment} status={status} />
          </div>
        )
      })}
    </div>
  )
}

export function TranscriptViewerAudio({
  onError,
  ...props
}: Omit<ComponentPropsWithoutRef<'audio'>, 'src' | 'controls'>) {
  const { audioProps } = useTranscriptViewerContext()
  return (
    <audio
      data-slot='transcript-audio'
      {...props}
      {...audioProps}
      onError={(event) => {
        audioProps.onError?.(event)
        onError?.(event)
      }}
    />
  )
}

export function TranscriptViewerPlayPauseButton({
  className,
  onClick,
  ...props
}: ComponentPropsWithoutRef<typeof Button>) {
  const { isPlaying, togglePlayback } = useTranscriptViewerContext()
  const { t } = useTranslation()
  const Icon = isPlaying ? Pause : Play

  return (
    <Button
      data-slot='transcript-play-pause-button'
      type='button'
      variant='outline'
      size='icon'
      aria-label={isPlaying ? t('Pause') : t('Play')}
      data-playing={isPlaying}
      className={cn('shrink-0 cursor-pointer', className)}
      {...props}
      onClick={(event) => {
        onClick?.(event)
        if (!event.defaultPrevented) togglePlayback()
      }}
    >
      <Icon className='size-5' aria-hidden='true' />
    </Button>
  )
}

type TranscriptViewerScrubBarProps = Omit<
  ComponentPropsWithoutRef<typeof ScrubBarContainer>,
  'duration' | 'value' | 'onScrub' | 'onScrubStart' | 'onScrubEnd'
> & {
  showTimeLabels?: boolean
  labelsClassName?: string
  trackClassName?: string
  progressClassName?: string
  thumbClassName?: string
}

export function TranscriptViewerScrubBar({
  className,
  showTimeLabels = true,
  labelsClassName,
  trackClassName,
  progressClassName,
  thumbClassName,
  ...props
}: TranscriptViewerScrubBarProps) {
  const { duration, currentTime, seekToTime, playbackFailed } =
    useTranscriptViewerContext()
  const { t } = useTranslation()

  return (
    <ScrubBarContainer
      data-slot='transcript-scrub-bar'
      duration={duration}
      value={currentTime}
      onScrub={seekToTime}
      className={className}
      {...props}
    >
      <div className='flex min-w-0 flex-1 flex-col gap-1'>
        <ScrubBarTrack aria-label={t('Audio')} className={trackClassName}>
          <ScrubBarProgress className={progressClassName} />
          <ScrubBarThumb className={thumbClassName} />
        </ScrubBarTrack>
        {showTimeLabels && (
          <div
            className={cn(
              'text-muted-foreground flex items-center justify-between text-xs',
              labelsClassName
            )}
          >
            <ScrubBarTimeLabel time={currentTime} />
            <ScrubBarTimeLabel time={Math.max(0, duration - currentTime)} />
          </div>
        )}
        {playbackFailed && (
          <p role='alert' className='text-destructive text-xs'>
            {t('Audio playback failed')}
          </p>
        )}
      </div>
    </ScrubBarContainer>
  )
}
