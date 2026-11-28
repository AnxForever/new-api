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
import { Mic, Pause, Play, RotateCcw, Upload, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { FilePicker } from '@/components/ui/file-picker'
import { AudioScrubber, MicrophoneWaveform } from '@/components/ui/waveform'
import { cn } from '@/lib/utils'

import { useVoiceRecorder } from '../hooks/use-voice-recorder'
import { formatBytes, formatDuration } from '../lib/audio'

interface CloneSamplePanelProps {
  file: File | null
  url: string
  duration: number
  peaks: number[]
  error: string
  warning: string
  disabled?: boolean
  onSelect: (file: File) => void
  onClear: () => void
}

export function CloneSamplePanel(props: CloneSamplePanelProps) {
  const { t } = useTranslation()
  const audioRef = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)
  const [current, setCurrent] = useState(0)
  const recorder = useVoiceRecorder({ onComplete: props.onSelect })

  useEffect(() => {
    setCurrent(0)
    setPlaying(false)
  }, [props.url])

  const togglePlay = () => {
    const audio = audioRef.current
    if (!audio) return
    if (playing) {
      audio.pause()
      return
    }
    void audio.play().catch(() => setPlaying(false))
  }

  const recording = recorder.state === 'recording'
  const requesting = recorder.state === 'requesting'

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('1. Voice sample')}</CardTitle>
        <CardDescription>
          {t(
            'Use 1–2 minutes of clear speech. The clone keeps the recording as-is: we do not run any automatic purification.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-4'>
        {props.file && !recording ? (
          <div className='space-y-3 rounded-xl border p-3'>
            <div className='flex items-center gap-3'>
              <Button
                type='button'
                variant='outline'
                size='icon'
                onClick={togglePlay}
                aria-label={playing ? t('Pause') : t('Play sample')}
              >
                {playing ? (
                  <Pause className='size-4' aria-hidden='true' />
                ) : (
                  <Play className='size-4' aria-hidden='true' />
                )}
              </Button>
              <div className='min-w-0 flex-1'>
                <AudioScrubber
                  data={props.peaks}
                  currentTime={current}
                  duration={props.duration}
                  height={56}
                  aria-label={t('Sample position')}
                  onSeek={(time) => {
                    if (audioRef.current) {
                      audioRef.current.currentTime = time
                      setCurrent(time)
                    }
                  }}
                />
              </div>
              <span className='text-muted-foreground shrink-0 text-xs tabular-nums'>
                {formatDuration(props.duration)}
              </span>
            </div>
            <div className='flex flex-wrap items-center justify-between gap-2 text-xs'>
              <span className='text-muted-foreground min-w-0 truncate'>
                {props.file.name} · {formatBytes(props.file.size)}
              </span>
              <div className='flex gap-2'>
                <FilePicker
                  inputId='clone-sample-replace'
                  accept='audio/*,video/*'
                  label={t('Replace sample')}
                  onSelect={props.onSelect}
                  disabled={props.disabled}
                >
                  {({ open }) => (
                    <Button
                      type='button'
                      variant='ghost'
                      size='sm'
                      onClick={open}
                    >
                      <RotateCcw className='size-4' aria-hidden='true' />
                      {t('Replace')}
                    </Button>
                  )}
                </FilePicker>
                <Button
                  type='button'
                  variant='ghost'
                  size='sm'
                  onClick={props.onClear}
                >
                  <X className='size-4' aria-hidden='true' />
                  {t('Remove')}
                </Button>
              </div>
            </div>
            <audio
              ref={audioRef}
              src={props.url || undefined}
              preload='metadata'
              className='hidden'
              onTimeUpdate={(event) =>
                setCurrent(event.currentTarget.currentTime)
              }
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onEnded={() => {
                setPlaying(false)
                setCurrent(0)
              }}
            />
          </div>
        ) : null}

        {recording ? (
          <div className='space-y-3 rounded-xl border p-3'>
            <MicrophoneWaveform
              active
              stream={recorder.stream}
              height={56}
              barColor='hsl(var(--primary))'
            />
            <div className='flex items-center justify-between gap-2'>
              <span className='text-sm tabular-nums'>
                {t('Recording… {{time}}', {
                  time: formatDuration(recorder.seconds),
                })}
              </span>
              <Button
                type='button'
                variant='destructive'
                size='sm'
                onClick={recorder.stop}
              >
                {t('Stop recording')}
              </Button>
            </div>
          </div>
        ) : null}

        {!props.file && !recording ? (
          <FilePicker
            inputId='clone-sample'
            accept='audio/*,video/*'
            label={t('Audio sample')}
            onSelect={props.onSelect}
            disabled={props.disabled}
            activeClassName='border-primary bg-primary/5'
          >
            {({ open, isDragActive }) => (
              <div
                className={cn(
                  'flex flex-col items-center gap-3 rounded-xl border border-dashed p-8 text-center transition-colors',
                  isDragActive && 'border-primary bg-primary/5'
                )}
              >
                <Upload
                  className='text-muted-foreground size-6'
                  aria-hidden='true'
                />
                <div className='space-y-1'>
                  <p className='text-sm font-medium'>
                    {t('Drop an audio file here, or choose one')}
                  </p>
                  <p className='text-muted-foreground text-xs'>
                    {t('MP3, WAV, M4A or a video file; up to 20 MB.')}
                  </p>
                </div>
                <Button type='button' variant='outline' onClick={open}>
                  {t('Choose an audio file')}
                </Button>
              </div>
            )}
          </FilePicker>
        ) : null}

        {!recording ? (
          <Button
            type='button'
            variant='secondary'
            size='sm'
            disabled={requesting || props.disabled}
            onClick={() => void recorder.start()}
          >
            <Mic className='size-4' aria-hidden='true' />
            {requesting
              ? t('Starting the microphone…')
              : t('Record in the browser')}
          </Button>
        ) : null}

        {recorder.error ? (
          <p className='text-destructive text-xs'>{recorder.error}</p>
        ) : null}
        {props.error ? (
          <p className='text-destructive text-xs'>{props.error}</p>
        ) : null}
        {!props.error && props.warning ? (
          <p className='text-xs text-amber-600 dark:text-amber-400'>
            {props.warning}
          </p>
        ) : null}

        <ul className='text-muted-foreground list-disc space-y-1 pl-4 text-xs'>
          <li>{t('One speaker, no background music, no reverb.')}</li>
          <li>
            {t(
              'MP3 at 128 kbps or higher is fine; WAV does not improve the clone.'
            )}
          </li>
          <li>
            {t('Need to remove background music first?')}{' '}
            <a className='text-primary underline' href='/voice-studio'>
              {t('Use the studio’s Audio Isolation first.')}
            </a>
          </li>
        </ul>
      </CardContent>
    </Card>
  )
}
