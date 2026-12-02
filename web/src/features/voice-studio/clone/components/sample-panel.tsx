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
  CheckCircle2,
  Circle,
  FileAudio,
  FilePlus2,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Upload,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { MicSelector } from '@/components/elevenlabs/mic-selector'
import {
  VoiceButton,
  type VoiceButtonState,
} from '@/components/elevenlabs/voice-button'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { FilePicker } from '@/components/ui/file-picker'
import { ShimmeringText } from '@/components/ui/shimmering-text'
import { AudioScrubber, StreamWaveform } from '@/components/ui/waveform'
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
  onNext?: () => void
}

export function CloneSamplePanel(props: CloneSamplePanelProps) {
  const { t } = useTranslation()
  const audioRef = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)
  const [current, setCurrent] = useState(0)
  const [deviceId, setDeviceId] = useState('')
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
  const wizard = Boolean(props.onNext)
  const startLabel = t('Record in the browser')
  const waitingLabel = t('Starting the microphone…')
  const stopLabel = t('Stop recording')
  let recordLabel = startLabel
  let voiceButtonState: VoiceButtonState = 'idle'
  if (recording) {
    recordLabel = stopLabel
    voiceButtonState = 'recording'
  } else if (requesting || props.disabled) {
    if (requesting) recordLabel = waitingLabel
    voiceButtonState = 'processing'
  } else if (recorder.state === 'error') {
    voiceButtonState = 'error'
  }
  const recordButton = !recording && (
    <Button
      type='button'
      variant='secondary'
      size='sm'
      disabled={requesting || props.disabled}
      onClick={() => void recorder.start()}
    >
      <Mic className='size-4' aria-hidden='true' />
      {requesting ? waitingLabel : startLabel}
    </Button>
  )

  const content = (
    <>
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
                height={wizard ? 40 : 56}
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
                    disabled={wizard && props.disabled}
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
                disabled={wizard && props.disabled}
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

      {!wizard && recording ? (
        <div className='space-y-3 rounded-xl border p-3'>
          <StreamWaveform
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
              {stopLabel}
            </Button>
          </div>
        </div>
      ) : null}

      {!wizard && !props.file && !recording ? (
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

      {!wizard ? recordButton : null}
    </>
  )

  const inputFeedback = (
    <>
      {recorder.error ? (
        <p
          role={wizard ? 'alert' : undefined}
          className='text-destructive text-xs'
        >
          {recorder.error}
        </p>
      ) : null}
      {props.error ? (
        <p
          role={wizard ? 'alert' : undefined}
          className='text-destructive text-xs'
        >
          {props.error}
        </p>
      ) : null}
      {!props.error && props.warning ? (
        <p className='text-xs text-amber-600 dark:text-amber-400'>
          {props.warning}
        </p>
      ) : null}
    </>
  )

  if (wizard) {
    const DurationIcon = props.file ? CheckCircle2 : Circle
    return (
      <Card className='gap-0 py-0' aria-busy={props.disabled}>
        <CardHeader className='border-b px-5 py-5 sm:px-6'>
          <div className='flex items-start gap-3'>
            <span className='anx-icon-tile size-10 shrink-0 rounded-xl'>
              <FileAudio className='size-[18px]' aria-hidden='true' />
            </span>
            <div className='space-y-1'>
              <CardTitle>{t('Audio sample')}</CardTitle>
              <CardDescription>
                {t('One person speaking, from 10 seconds to 3 minutes.')}
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className='space-y-4 px-5 py-5 sm:px-6 sm:py-6'>
          <div
            className={cn(
              'rounded-2xl border border-dashed transition-colors',
              !props.file && !recording && 'bg-muted/25',
              recording && 'bg-muted/20 p-4'
            )}
          >
            {recording ? (
              <span className='text-sm tabular-nums'>
                {t('Recording… {{time}}', {
                  time: formatDuration(recorder.seconds),
                })}
              </span>
            ) : null}
            {!props.file && !recording ? (
              <FilePicker
                inputId='clone-sample'
                accept='audio/*,video/*'
                label={t('Audio sample')}
                onSelect={props.onSelect}
                disabled={props.disabled || requesting}
                className='w-full rounded-2xl text-center'
                activeClassName='border-primary bg-primary/5 ring-1 ring-primary'
              >
                {({ open }) => (
                  <Button
                    type='button'
                    variant='ghost'
                    disabled={props.disabled || requesting}
                    onClick={open}
                    className='h-auto min-h-64 w-full flex-col gap-4 rounded-2xl px-6 py-10 whitespace-normal'
                  >
                    <span className='anx-icon-tile size-14 rounded-2xl'>
                      <FilePlus2 className='size-6' aria-hidden='true' />
                    </span>
                    <span className='space-y-1.5'>
                      <span className='block text-base font-medium'>
                        {t('Drop an audio file here, or choose one')}
                      </span>
                      <span className='text-muted-foreground block text-sm'>
                        {t('MP3, WAV, M4A or a video file; up to 20 MB.')}
                      </span>
                    </span>
                    <span className='bg-background mt-1 inline-flex h-9 items-center rounded-lg border px-4 text-sm font-medium shadow-xs'>
                      {t('Choose an audio file')}
                    </span>
                  </Button>
                )}
              </FilePicker>
            ) : null}
            <div className='flex flex-wrap items-center justify-center gap-2 border-t px-4 py-3'>
              <VoiceButton
                state={voiceButtonState}
                stream={recorder.stream}
                variant='outline'
                aria-label={recordLabel}
                label={
                  requesting ? (
                    <ShimmeringText text={recordLabel} startOnView={false} />
                  ) : (
                    recordLabel
                  )
                }
                trailing={<Mic className='text-muted-foreground size-3.5' />}
                focusableWhenDisabled
                className='h-auto min-h-8 max-w-full whitespace-normal'
                waveformClassName='w-16 sm:w-24'
                onPress={() => {
                  if (recording) recorder.stop()
                  else void recorder.start(deviceId)
                }}
              />
              <MicSelector
                value={deviceId}
                onValueChange={setDeviceId}
                disabled={recording || requesting || props.disabled}
                recording={recording}
                className='w-auto max-w-44 sm:w-auto'
              />
            </div>
          </div>
          {content}
          {inputFeedback}
        </CardContent>
        <CardFooter className='bg-background sticky bottom-0 z-10 flex items-center justify-between gap-3 border-t px-5 py-4 sm:px-6'>
          <p className='text-muted-foreground flex items-center gap-2 text-xs'>
            <DurationIcon
              className={cn(
                'size-4 shrink-0',
                props.file && 'text-emerald-600 dark:text-emerald-400'
              )}
              aria-hidden='true'
            />
            {t('At least {{value}}', { value: t('10 seconds') })}
          </p>
          <Button
            type='button'
            size='lg'
            className='min-h-11 min-w-24'
            disabled={!props.file || recording || requesting || props.disabled}
            onClick={props.onNext}
          >
            {t('Next')}
          </Button>
        </CardFooter>
      </Card>
    )
  }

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
        {content}
        {inputFeedback}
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
