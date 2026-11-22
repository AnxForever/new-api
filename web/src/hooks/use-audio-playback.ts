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

import { useCallback, useEffect, useRef, useState } from 'react'

type PlaybackState = {
  key: string | null
  status: 'idle' | 'loading' | 'playing' | 'error'
}

const IDLE: PlaybackState = { key: null, status: 'idle' }

/**
 * Registers a self-managed player (a MediaSource stream, not a blob URL) as
 * the one active playback, so the same never-overlap rule applies to it.
 */
export function claimActivePlayback(stop: () => void): void {
  stopActivePlayback?.()
  stopActivePlayback = stop
}

// Library previews and generated speech must never talk over each other.
let stopActivePlayback: (() => void) | undefined

export function useAudioPlayback() {
  const [playback, setPlayback] = useState<PlaybackState>(IDLE)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const cleanupRef = useRef<(() => void) | undefined>(undefined)

  const stop: () => void = useCallback(() => {
    const audio = audioRef.current
    // Invalidate callbacks before pause/load can reject an outstanding play().
    audioRef.current = null
    cleanupRef.current?.()
    cleanupRef.current = undefined
    if (stopActivePlayback === stop) stopActivePlayback = undefined
    if (audio) {
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
    }
    setPlayback(IDLE)
  }, [])

  const play = useCallback(
    (url: string, key: string) => {
      stopActivePlayback?.()
      const audio = new Audio()
      audioRef.current = audio
      stopActivePlayback = stop
      setPlayback({ key, status: 'loading' })

      const playing = () => {
        if (audioRef.current !== audio) return
        setPlayback((previous) =>
          previous.status === 'playing' ? previous : { key, status: 'playing' }
        )
      }
      const waiting = () => {
        if (audioRef.current === audio) setPlayback({ key, status: 'loading' })
      }
      const ended = () => {
        if (audioRef.current === audio) stop()
      }
      const failed = () => {
        if (audioRef.current !== audio) return
        stop()
        setPlayback({ key, status: 'error' })
      }

      audio.addEventListener('playing', playing)
      audio.addEventListener('waiting', waiting)
      audio.addEventListener('ended', ended)
      audio.addEventListener('error', failed)
      cleanupRef.current = () => {
        audio.removeEventListener('playing', playing)
        audio.removeEventListener('waiting', waiting)
        audio.removeEventListener('ended', ended)
        audio.removeEventListener('error', failed)
      }
      audio.preload = 'none'
      audio.src = url
      // Keep play() in the click gesture; awaiting a download first loses the
      // browser's user activation on mobile.
      void audio.play().then(playing, (error: unknown) => {
        if (audioRef.current !== audio) return
        if (error instanceof Error && error.name === 'AbortError') {
          stop()
          return
        }
        failed()
      })
    },
    [stop]
  )

  useEffect(() => stop, [stop])

  return { playback, play, stop }
}
