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
/** Read a local file's duration without uploading it. Resolves 0 when the
 * browser cannot decode the container, which the caller shows as an error. */
export function readAudioDuration(file: File): Promise<number> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file)
    const audio = new Audio()
    const done = (value: number) => {
      URL.revokeObjectURL(url)
      audio.removeAttribute('src')
      resolve(value)
    }
    const timer = window.setTimeout(() => done(0), 10_000)
    audio.preload = 'metadata'
    audio.addEventListener(
      'loadedmetadata',
      () => {
        window.clearTimeout(timer)
        done(Number.isFinite(audio.duration) ? audio.duration : 0)
      },
      { once: true }
    )
    audio.addEventListener(
      'error',
      () => {
        window.clearTimeout(timer)
        done(0)
      },
      { once: true }
    )
    audio.src = url
  })
}

/** Downsample the decoded waveform to `bars` peaks between 0 and 1. A file the
 * browser cannot decode returns an empty list and the UI falls back to flat
 * bars; it never blocks the clone. */
export async function computePeaks(file: File, bars = 64): Promise<number[]> {
  try {
    const buffer = await file.arrayBuffer()
    const context = new AudioContext()
    try {
      const audio = await context.decodeAudioData(buffer)
      const channel = audio.getChannelData(0)
      const block = Math.max(1, Math.floor(channel.length / bars))
      const peaks: number[] = []
      for (let index = 0; index < bars; index += 1) {
        let peak = 0
        const start = index * block
        for (let i = start; i < start + block && i < channel.length; i += 1) {
          peak = Math.max(peak, Math.abs(channel[i]))
        }
        peaks.push(Math.min(1, peak))
      }
      return peaks
    } finally {
      void context.close()
    }
  } catch {
    return []
  }
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00'
  const whole = Math.round(seconds)
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}
