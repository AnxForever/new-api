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
// The billed model behind /api/user/voices/music; the studio reads its
// per-second price from the published pricing table.
export const MUSIC_PRICING_MODEL = 'eleven-music'

// Model ids accepted by the gateway for /v1/music, in default-first order.
// Labels are product versions, not translated copy.
export const MUSIC_MODEL_OPTIONS = [
  { id: 'music_v2_5', label: 'Music v2.5' },
  { id: 'music_v2', label: 'Music v2' },
  { id: 'music_v1', label: 'Music v1' },
] as const

// The upstream accepts 3 s to 10 min per track. The studio offers fixed
// presets; the gateway bounds the committed length before billing.
export const MUSIC_LENGTH_OPTIONS_MS = [
  10000, 15000, 30000, 60000, 120000, 180000, 300000, 600000,
] as const

export const MUSIC_PROMPT_LIMIT_RUNES = 2000
export const MUSIC_SECTION_MIN_MS = 3000
export const MUSIC_SECTION_MAX_MS = 120000
export const MUSIC_TOTAL_MAX_MS = 600000

export const MUSIC_OUTPUT_FORMAT_OPTIONS = [
  { id: 'mp3_44100_128', label: 'MP3 128 kbps', ext: 'mp3' },
  { id: 'mp3_44100_192', label: 'MP3 192 kbps', ext: 'mp3' },
  { id: 'opus_48000_128', label: 'Opus 128 kbps', ext: 'opus' },
  { id: 'pcm_44100', label: 'PCM 44.1 kHz', ext: 'pcm' },
] as const

export function musicOutputExtension(outputFormat?: string): string {
  const matched = MUSIC_OUTPUT_FORMAT_OPTIONS.find(
    (item) => item.id === outputFormat
  )
  return matched?.ext ?? 'mp3'
}

export function formatMusicLength(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  if (remainder === 0) return `${minutes}m`
  return `${minutes}m ${remainder}s`
}

export function sumPlanDurationMS(plan: {
  sections?: Array<{ duration_ms?: number }>
  chunks?: Array<Record<string, unknown>>
}): number {
  const sections = Array.isArray(plan.sections) ? plan.sections : []
  const chunks = Array.isArray(plan.chunks) ? plan.chunks : []
  let total = 0
  for (const item of [...sections, ...chunks]) {
    const duration = Number(item.duration_ms)
    if (Number.isFinite(duration) && duration > 0) total += duration
  }
  return total
}
