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
import { Download, Loader2, Mic, Square } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import {
  SpeechInput,
  SpeechInputCancelButton,
  SpeechInputPreview,
  SpeechInputRecordButton,
} from '@/components/elevenlabs/speech-input'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { api } from '@/lib/api'
import { isCreatorStudio } from '@/lib/creator-studio'
import { requireServerSuccess } from '@/lib/server-error-message'

const REALTIME_MODELS = [
  { value: 'scribe_v3_live', label: 'Scribe v3 Live' },
  { value: 'scribe_v2_realtime', label: 'Scribe v2 Realtime' },
] as const

const SAMPLE_RATE = 16000
// One upstream chunk per quarter second keeps the base64 frames small while
// staying far below the per-chunk ceiling.
const CHUNK_SAMPLES = SAMPLE_RATE / 4
const KEY_SUBPROTOCOL_PREFIX = 'elevenlabs-key.'
const SHARED_TOKEN_ENDPOINT = '/api/user/voice-tools/realtime-stt-token'

// The worklet only taps the microphone track; the resampling happens by
// constructing the context at 16 kHz and the conversion on the main thread.
// Its source ships as a Blob so the panel stays a single file.
const WORKLET_SOURCE = `
class PcmTap extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length > 0) {
      this.port.postMessage(input[0].slice(0));
    }
    return true;
  }
}
registerProcessor('pcm-tap', PcmTap);
`

function floatToInt16(input: Float32Array): Int16Array {
  const output = new Int16Array(input.length)
  for (let index = 0; index < input.length; index++) {
    const sample = Math.max(-1, Math.min(1, input[index]))
    output[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff
  }
  return output
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step))
  }
  return btoa(binary)
}

interface RealtimeEvent {
  message_type?: string
  text?: string
  error?: { message?: string } | string
}

// The shared variant mints a single-use token through the site and connects
// straight to the official socket, so the upstream host is fixed.
const OFFICIAL_REALTIME_STT_URL =
  'wss://api.elevenlabs.io/v1/speech-to-text/realtime'
const SHARED_SESSION_SECONDS = 900

/** Live microphone transcription through the site's own-key relay. */
export function RealtimeTranscribePanel(props: {
  apiKey?: string
  /** byok relays through the site with the caller's key; shared mints a token. */
  variant?: 'byok' | 'shared'
}) {
  const shared = props.variant === 'shared'
  const { t } = useTranslation()
  const [model, setModel] = useState<string>(REALTIME_MODELS[0].value)
  const [language, setLanguage] = useState('')
  const [status, setStatus] = useState<'idle' | 'connecting' | 'listening'>(
    'idle'
  )
  const [committed, setCommitted] = useState('')
  const [partial, setPartial] = useState('')
  const [error, setError] = useState('')
  const socketRef = useRef<WebSocket | null>(null)
  const audioRef = useRef<{
    context: AudioContext
    stream: MediaStream
    worklet: AudioWorkletNode
  } | null>(null)
  const pendingRef = useRef<Float32Array[]>([])
  const pendingSamplesRef = useRef(0)

  const teardownAudio = useCallback(() => {
    const audio = audioRef.current
    audioRef.current = null
    pendingRef.current = []
    pendingSamplesRef.current = 0
    if (!audio) return
    audio.worklet.disconnect()
    audio.context.close()
    for (const track of audio.stream.getTracks()) track.stop()
  }, [])

  const stopListening = useCallback(() => {
    const socket = socketRef.current
    socketRef.current = null
    teardownAudio()
    setStatus('idle')
    setPartial('')
    if (socket && socket.readyState === WebSocket.OPEN) {
      try {
        socket.send(
          JSON.stringify({
            message_type: 'input_audio_chunk',
            audio_base_64: '',
            commit: true,
            sample_rate: SAMPLE_RATE,
          })
        )
      } catch {
        // The relay may already be gone; the close below is authoritative.
      }
      socket.close(1000, 'client stopped')
    }
  }, [teardownAudio])

  useEffect(() => {
    return () => {
      const socket = socketRef.current
      socketRef.current = null
      teardownAudio()
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.close(1000, 'component unmounted')
      }
    }
  }, [teardownAudio])

  const handleEvent = useCallback(
    (raw: string) => {
      let event: RealtimeEvent
      try {
        event = JSON.parse(raw) as RealtimeEvent
      } catch {
        return
      }
      switch (event.message_type) {
        case 'session_started':
          setStatus('listening')
          return
        case 'partial_transcript':
          setPartial(event.text ?? '')
          return
        case 'committed_transcript':
          setCommitted((current) => {
            const next = event.text ?? ''
            if (!next) return current
            return current ? `${current} ${next}` : next
          })
          setPartial('')
          return
        case 'warning':
          if (event.text) toast.warning(event.text)
          return
        default:
          if (event.message_type?.endsWith('_error') || event.error) {
            const detail =
              typeof event.error === 'string'
                ? event.error
                : (event.error?.message ?? event.message_type ?? '')
            setError(detail || t('The transcription session failed.'))
          }
      }
    },
    [t]
  )

  const feedAudio = useCallback((chunk: Float32Array) => {
    const socket = socketRef.current
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    pendingRef.current.push(chunk)
    pendingSamplesRef.current += chunk.length
    if (pendingSamplesRef.current < CHUNK_SAMPLES) return
    const merged = new Float32Array(pendingSamplesRef.current)
    let offset = 0
    for (const piece of pendingRef.current) {
      merged.set(piece, offset)
      offset += piece.length
    }
    pendingRef.current = []
    pendingSamplesRef.current = 0
    const pcm = floatToInt16(merged)
    const payload = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
    socket.send(
      JSON.stringify({
        message_type: 'input_audio_chunk',
        audio_base_64: bytesToBase64(payload),
        commit: false,
        sample_rate: SAMPLE_RATE,
      })
    )
  }, [])

  const startListening = useCallback(async () => {
    if (!props.apiKey || status !== 'idle') return
    setStatus('connecting')
    setError('')
    setCommitted('')
    setPartial('')
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
      })
    } catch {
      setStatus('idle')
      toast.error(t('Microphone access was refused. Allow it and try again.'))
      return
    }
    let context: AudioContext
    try {
      context = new AudioContext({ sampleRate: SAMPLE_RATE })
      const blob = new Blob([WORKLET_SOURCE], {
        type: 'application/javascript',
      })
      const blobUrl = URL.createObjectURL(blob)
      try {
        await context.audioWorklet.addModule(blobUrl)
      } finally {
        URL.revokeObjectURL(blobUrl)
      }
      const worklet = new AudioWorkletNode(context, 'pcm-tap')
      worklet.port.addEventListener('message', (event: MessageEvent) => {
        feedAudio(event.data as Float32Array)
      })
      const source = context.createMediaStreamSource(stream)
      source.connect(worklet)
      // The worklet only observes the mic; it never feeds playback back.
      audioRef.current = { context, stream, worklet }
    } catch (mediaError) {
      for (const track of stream.getTracks()) track.stop()
      setStatus('idle')
      toast.error(
        (mediaError as Error).message ||
          t('This browser cannot capture audio at 16 kHz.')
      )
      return
    }

    const params = new URLSearchParams({ model_id: model })
    const languageCode = language.trim().toLowerCase()
    if (languageCode) params.set('language_code', languageCode)
    let socket: WebSocket
    if (shared) {
      // The shared route mints a single-use token server-side; the browser
      // then speaks to the official socket directly, so the wire format has
      // to be declared here instead of by the relay.
      params.set('audio_format', 'pcm_16000')
      let token: string
      try {
        const res = await api.post(SHARED_TOKEN_ENDPOINT, {
          max_session_duration_seconds: SHARED_SESSION_SECONDS,
        })
        requireServerSuccess(res.data)
        token = String(
          (res.data?.data as { token?: string } | undefined)?.token ?? ''
        )
      } catch (tokenError) {
        teardownAudio()
        setStatus('idle')
        toast.error((tokenError as Error).message)
        return
      }
      if (!token) {
        teardownAudio()
        setStatus('idle')
        toast.error(t('The transcription session failed.'))
        return
      }
      params.set('token', token)
      socket = new WebSocket(`${OFFICIAL_REALTIME_STT_URL}?${params}`)
    } else {
      const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws'
      socket = new WebSocket(
        `${scheme}://${window.location.host}/api/user/byok/realtime-stt?${params}`,
        `${KEY_SUBPROTOCOL_PREFIX}${props.apiKey}`
      )
    }
    socketRef.current = socket
    socket.addEventListener('message', (message) => {
      if (typeof message.data === 'string') handleEvent(message.data)
    })
    socket.addEventListener('error', () => {
      setError(
        t('The transcription connection failed. Check the key and retry.')
      )
    })
    socket.addEventListener('close', () => {
      if (socketRef.current === socket) socketRef.current = null
      teardownAudio()
      setStatus('idle')
      setPartial('')
    })
  }, [
    feedAudio,
    handleEvent,
    language,
    model,
    props.apiKey,
    shared,
    status,
    t,
    teardownAudio,
  ])

  const download = useCallback(() => {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(
      new Blob([committed], { type: 'text/plain;charset=utf-8' })
    )
    link.download = 'transcript.txt'
    link.click()
    URL.revokeObjectURL(link.href)
  }, [committed])

  const listening = status !== 'idle'
  let buttonIcon = <Mic className='size-4' />
  let buttonLabel = t('Start listening')
  if (status === 'connecting') {
    buttonIcon = <Loader2 className='size-4 animate-spin' />
    buttonLabel = t('Connecting…')
  } else if (listening) {
    buttonIcon = <Square className='size-4' />
    buttonLabel = t('Stop listening')
  }
  let emptyHint = t('Connect your key first, then start a live transcription.')
  if (shared) {
    emptyHint = t(
      'Press Start listening, allow the microphone, and the transcript appears here as you speak. Transcription runs on the shared official account and every session is time-capped.'
    )
  } else if (props.apiKey) {
    emptyHint = t(
      'Press Start listening, allow the microphone, and the transcript appears here as you speak. Audio is transcribed on your own ElevenLabs account.'
    )
  }

  return (
    <div className='space-y-3 rounded-lg border p-3'>
      <div className='flex flex-wrap items-center gap-2'>
        {isCreatorStudio ? (
          <SpeechInput
            controller={{
              isConnected: status === 'listening',
              isConnecting: status === 'connecting',
              transcript: [committed, partial].filter(Boolean).join(' '),
              start: startListening,
              stop: stopListening,
              cancel: () => {
                stopListening()
                setCommitted('')
                setPartial('')
              },
            }}
          >
            <SpeechInputRecordButton disabled={!shared && !props.apiKey} />
            <SpeechInputPreview />
            <SpeechInputCancelButton />
          </SpeechInput>
        ) : (
          <Button
            variant={listening ? 'destructive' : 'default'}
            disabled={(!shared && !props.apiKey) || status === 'connecting'}
            onClick={() => {
              if (listening) stopListening()
              else void startListening()
            }}
          >
            {buttonIcon}
            {buttonLabel}
          </Button>
        )}
        <Select
          value={model}
          onValueChange={(value) => {
            if (value) setModel(value)
          }}
        >
          <SelectTrigger className='w-44'>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {REALTIME_MODELS.map((entry) => (
              <SelectItem key={entry.value} value={entry.value}>
                {entry.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <input
          aria-label={t('Spoken language (optional)')}
          className='border-input bg-background h-9 w-32 rounded-md border px-2 text-sm'
          maxLength={3}
          placeholder={t('auto')}
          value={language}
          onChange={(event) => setLanguage(event.target.value)}
        />
        {status === 'listening' ? (
          <span className='text-muted-foreground text-xs'>
            {t('Listening… speak now.')}
          </span>
        ) : null}
      </div>
      {error ? <p className='text-destructive text-xs'>{error}</p> : null}
      <div
        className='text-sm whitespace-pre-wrap'
        aria-live='polite'
        aria-label={t('Live transcript')}
      >
        {committed || partial ? (
          <>
            {committed}
            {partial ? (
              <span className='text-muted-foreground'> {partial}</span>
            ) : null}
          </>
        ) : (
          <span className='text-muted-foreground text-xs'>{emptyHint}</span>
        )}
      </div>
      {committed ? (
        <div className='flex gap-2'>
          <Button
            size='sm'
            variant='outline'
            onClick={async () => {
              await navigator.clipboard.writeText(committed)
              toast.success(t('Copied'))
            }}
          >
            {t('Copy transcript')}
          </Button>
          <Button size='sm' variant='outline' onClick={download}>
            <Download className='size-4' />
            {t('Download .txt')}
          </Button>
          <Button
            size='sm'
            variant='ghost'
            onClick={() => {
              setCommitted('')
              setPartial('')
            }}
          >
            {t('Clear')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
