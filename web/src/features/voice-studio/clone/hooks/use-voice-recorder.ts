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
import i18next from 'i18next'
import { useEffect, useRef, useState } from 'react'

import { SAMPLE_LIMITS } from '../constants'

export type RecorderState = 'idle' | 'requesting' | 'recording' | 'error'

function pickMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined
  return [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ].find((type) => MediaRecorder.isTypeSupported(type))
}

function extensionFor(type: string): string {
  if (type.includes('mp4')) return 'm4a'
  if (type.includes('ogg')) return 'ogg'
  if (type.includes('wav')) return 'wav'
  return 'webm'
}

/**
 * Record a clone sample in the browser. The mic constraints leave the audio
 * untouched (no echo cancellation or noise suppression) so the clone hears the
 * same recording the user made; the page tells them to use a quiet room.
 */
export function useVoiceRecorder(options: {
  onComplete: (file: File) => void
  maxSeconds?: number
}) {
  const maxSeconds = options.maxSeconds ?? SAMPLE_LIMITS.maxSeconds
  const [state, setState] = useState<RecorderState>('idle')
  const [error, setError] = useState('')
  const [seconds, setSeconds] = useState(0)
  const [stream, setStream] = useState<MediaStream | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const timerRef = useRef<number | undefined>(undefined)
  const streamRef = useRef<MediaStream | null>(null)
  const mountedRef = useRef(true)
  const shouldSaveRef = useRef(true)
  const onCompleteRef = useRef(options.onComplete)
  onCompleteRef.current = options.onComplete

  const stopRecording = (save: boolean) => {
    shouldSaveRef.current = save
    const recorder = recorderRef.current
    if (recorder && recorder.state !== 'inactive') recorder.stop()
    recorderRef.current = null
    if (timerRef.current !== undefined) {
      window.clearInterval(timerRef.current)
      timerRef.current = undefined
    }
  }

  const stop = () => stopRecording(true)

  const start = async (deviceId?: string) => {
    if (state === 'recording' || state === 'requesting') return
    setError('')
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      setState('error')
      setError(
        i18next.t(
          'Recording is not supported in this browser. Upload a file instead.'
        )
      )
      return
    }
    setState('requesting')
    try {
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      })
      if (!mountedRef.current) {
        mic.getTracks().forEach((track) => track.stop())
        return
      }
      streamRef.current = mic
      setStream(mic)
      const mimeType = pickMimeType()
      const recorder = new MediaRecorder(
        mic,
        mimeType ? { mimeType } : undefined
      )
      chunksRef.current = []
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data)
      }
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, {
          type: recorder.mimeType || mimeType || 'audio/webm',
        })
        mic.getTracks().forEach((track) => track.stop())
        streamRef.current = null
        if (!mountedRef.current) return
        setStream(null)
        setState('idle')
        setSeconds(0)
        if (shouldSaveRef.current && blob.size > 0) {
          onCompleteRef.current(
            new File([blob], `recording.${extensionFor(blob.type)}`, {
              type: blob.type,
            })
          )
        }
      }
      recorder.addEventListener('error', () => {
        mic.getTracks().forEach((track) => track.stop())
        streamRef.current = null
        recorderRef.current = null
        if (timerRef.current !== undefined) {
          window.clearInterval(timerRef.current)
          timerRef.current = undefined
        }
        if (!mountedRef.current) return
        setStream(null)
        setState('error')
        setError(i18next.t('Recording failed. Try again.'))
      })
      recorder.start(250)
      recorderRef.current = recorder
      setState('recording')
      setSeconds(0)
      timerRef.current = window.setInterval(() => {
        setSeconds((previous) => {
          const next = previous + 1
          if (next >= maxSeconds) {
            stop()
            return maxSeconds
          }
          return next
        })
      }, 1000)
    } catch (error) {
      if (!mountedRef.current) return
      setState('error')
      setError(
        error instanceof DOMException && error.name === 'NotAllowedError'
          ? i18next.t(
              'Microphone access was denied. Allow it in the browser or upload a file instead.'
            )
          : i18next.t('Could not start recording. Upload a file instead.')
      )
    }
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      stopRecording(false)
      streamRef.current?.getTracks().forEach((track) => track.stop())
      streamRef.current = null
    }
    // `stopRecording` only touches refs and the recorder instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return { state, error, seconds, stream, start, stop }
}
