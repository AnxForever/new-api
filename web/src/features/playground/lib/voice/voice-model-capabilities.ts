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
 * ElevenLabs models diverge: v4 only honours stability/similarity_boost and
 * expects emotion as audio tags, while Flash/Turbo trim expression for
 * latency. Showing a slider that does nothing is worse than disabling it.
 */
export interface VoiceModelCapabilities {
  style: boolean
  speed: boolean
  audioTags: boolean
  latencyFirst: boolean
}

export function getVoiceModelCapabilities(
  model: string
): VoiceModelCapabilities {
  const name = model.toLowerCase()
  // OpenAI names reach the same ElevenLabs models through the adapter.
  if (name === 'tts-1' || name === 'tts-1-hd' || name === 'gpt-4o-mini-tts') {
    return { style: false, speed: false, audioTags: true, latencyFirst: false }
  }
  if (name.includes('v4')) {
    return { style: false, speed: false, audioTags: true, latencyFirst: false }
  }
  if (name.includes('v3')) {
    return { style: true, speed: true, audioTags: true, latencyFirst: false }
  }
  if (name.includes('flash') || name.includes('turbo')) {
    return { style: true, speed: true, audioTags: false, latencyFirst: true }
  }
  return { style: true, speed: true, audioTags: false, latencyFirst: false }
}
