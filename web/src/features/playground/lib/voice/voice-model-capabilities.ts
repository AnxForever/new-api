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
/**
 * How the selected speech model reacts to the tuning knobs.
 *
 * ElevenLabs models diverge: v4 only honours stability/similarity_boost, while
 * Flash/Turbo trim expression for latency. Showing a slider that does nothing
 * is worse than disabling it.
 *
 * Audio tags such as [whispers] are not a per-model capability: the Vibi path
 * strips them, while voices served by the official API honour them. The UI
 * names the official voices next to the tuning controls instead of advertising
 * tags for every model.
 */
export interface VoiceModelCapabilities {
  style: boolean
  speed: boolean
  latencyFirst: boolean
}

/** Official tag support is model-level: v3, v4 and v4 Turbo only. */
export function modelSupportsOfficialTags(model: string): boolean {
  const name = model.trim().toLowerCase()
  if (name === 'tts-1' || name === 'tts-1-hd' || name === 'gpt-4o-mini-tts') {
    return true
  }
  return (
    name === 'eleven-v3' ||
    name === 'eleven-v4' ||
    name === 'eleven-v4-turbo'
  )
}

export function getVoiceModelCapabilities(
  model: string
): VoiceModelCapabilities {
  const name = model.toLowerCase()
  // OpenAI names reach the same ElevenLabs models through the adapter.
  if (name === 'tts-1' || name === 'tts-1-hd' || name === 'gpt-4o-mini-tts') {
    return { style: false, speed: false, latencyFirst: false }
  }
  if (name.includes('v4')) {
    return { style: false, speed: false, latencyFirst: false }
  }
  if (name.includes('v3')) {
    return { style: true, speed: true, latencyFirst: false }
  }
  if (name.includes('flash') || name.includes('turbo')) {
    return { style: true, speed: true, latencyFirst: true }
  }
  return { style: true, speed: true, latencyFirst: false }
}
