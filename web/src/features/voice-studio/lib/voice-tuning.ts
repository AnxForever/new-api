/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import type {
  VoiceAudioEffects,
  VoiceSettings,
} from '@/features/playground/types'

import type { VoiceTuningEffects, VoiceTuningSettings } from '../api'

export const VOICE_SELF_CHECK_TEXT =
  '你好，这是一次音色自检。听到这段话，就说明这个档案已经在生效。'

// The API stores the speech documents in their snake_case provider shape, while
// the studio keeps the camelCase config it edits. These converters are shared
// by voice profiles and character bindings so both store the same document.
export function toTuningSettings(settings: VoiceSettings): VoiceTuningSettings {
  const out: VoiceTuningSettings = {
    stability: settings.stability,
    similarity_boost: settings.similarityBoost,
    style: settings.style,
    use_speaker_boost: settings.useSpeakerBoost,
  }
  if (settings.speed !== undefined) out.speed = settings.speed
  if (settings.pitch !== undefined) out.pitch = settings.pitch
  if (settings.vol !== undefined) out.vol = settings.vol
  if (settings.cloneStrength !== undefined) {
    out.clone_strength = settings.cloneStrength
  }
  return out
}

export function fromTuningSettings(
  settings: VoiceTuningSettings
): Partial<VoiceSettings> {
  const out: Partial<VoiceSettings> = {}
  if (settings.stability !== undefined) out.stability = settings.stability
  if (settings.similarity_boost !== undefined) {
    out.similarityBoost = settings.similarity_boost
  }
  if (settings.style !== undefined) out.style = settings.style
  if (settings.use_speaker_boost !== undefined) {
    out.useSpeakerBoost = settings.use_speaker_boost
  }
  if (settings.speed !== undefined) out.speed = settings.speed
  if (settings.pitch !== undefined) out.pitch = settings.pitch
  if (settings.vol !== undefined) out.vol = settings.vol
  if (settings.clone_strength !== undefined) {
    out.cloneStrength = settings.clone_strength
  }
  return out
}

export function toTuningEffects(
  effects?: VoiceAudioEffects
): VoiceTuningEffects {
  if (!effects) return {}
  const out: VoiceTuningEffects = {}
  if (effects.filterPresetId) out.filter_preset_id = effects.filterPresetId
  if (effects.distance !== undefined) out.distance = effects.distance
  if (effects.environmentId) out.environment_id = effects.environmentId
  if (effects.sendLevel !== undefined) out.send_level = effects.sendLevel
  if (effects.backgroundNoiseId) {
    out.background_noise_id = effects.backgroundNoiseId
  }
  if (effects.pan !== undefined) out.pan = effects.pan
  return out
}

export function fromTuningEffects(
  effects: VoiceTuningEffects
): VoiceAudioEffects | undefined {
  if (Object.keys(effects).length === 0) return undefined
  const out: VoiceAudioEffects = {}
  if (effects.filter_preset_id) out.filterPresetId = effects.filter_preset_id
  if (effects.distance !== undefined) out.distance = effects.distance
  if (effects.environment_id) out.environmentId = effects.environment_id
  if (effects.send_level !== undefined) out.sendLevel = effects.send_level
  if (effects.background_noise_id) {
    out.backgroundNoiseId = effects.background_noise_id
  }
  if (effects.pan !== undefined) out.pan = effects.pan
  return out
}
