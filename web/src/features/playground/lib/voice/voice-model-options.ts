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
 * Presentation metadata for the speech model picker. The channel exposes raw
 * model ids; showing them bare in a dropdown says nothing about latency,
 * pricing tier or whether audio tags work. Descriptions are i18n keys.
 */
export type VoiceModelTier =
  | 'recommended'
  | 'standard'
  | 'value'
  | 'compat'
  | 'other'

export interface VoiceModelOption {
  value: string
  label: string
  description: string
  tier: VoiceModelTier
}

interface VoiceModelMeta {
  label: string
  description: string
  tier: VoiceModelTier
}

const MODEL_META: Record<string, VoiceModelMeta> = {
  'eleven-flash-v2.5': {
    label: 'Flash v2.5',
    description: 'Low latency and half price — best for chat narration.',
    tier: 'recommended',
  },
  'eleven-v4': {
    label: 'v4',
    description: 'Most expressive; use audio tags instead of style or speed.',
    tier: 'standard',
  },
  'eleven-v3': {
    label: 'v3',
    description: 'Emotionally rich; supports audio tags.',
    tier: 'standard',
  },
  'eleven-multilingual-v2': {
    label: 'Multilingual v2',
    description: 'Stable long-form narration in 29 languages.',
    tier: 'standard',
  },
  'eleven-storytel-v2': {
    label: 'Storytel v2',
    description: 'Audiobook narration.',
    tier: 'standard',
  },
  'eleven-v4-turbo': {
    label: 'v4 Turbo',
    description: 'Cheaper v4 tier; audio tags, no style or speed.',
    tier: 'value',
  },
  'eleven-v3-conversational': {
    label: 'v3 Conversational',
    description: 'Conversational delivery with audio tags.',
    tier: 'value',
  },
  'eleven-turbo-v2.5': {
    label: 'Turbo v2.5',
    description: 'Low latency; trims some expression.',
    tier: 'value',
  },
  'tts-1': {
    label: 'tts-1',
    description: 'OpenAI-compatible alias for v4 Turbo.',
    tier: 'compat',
  },
  'tts-1-hd': {
    label: 'tts-1-hd',
    description: 'OpenAI-compatible alias for v4.',
    tier: 'compat',
  },
  'gpt-4o-mini-tts': {
    label: 'gpt-4o-mini-tts',
    description: 'OpenAI-compatible alias for v4 Turbo.',
    tier: 'compat',
  },
}

const TIER_ORDER: VoiceModelTier[] = [
  'recommended',
  'standard',
  'value',
  'compat',
  'other',
]

export function describeVoiceModel(value: string): VoiceModelOption {
  const meta = MODEL_META[value.toLowerCase()]
  if (!meta) {
    return { value, label: value, description: '', tier: 'other' }
  }
  return { value, ...meta }
}

export interface VoiceModelGroup {
  tier: VoiceModelTier
  items: VoiceModelOption[]
}

/** Groups models by tier while preserving the order the API returned. */
export function groupVoiceModels(
  models: readonly { value: string }[]
): VoiceModelGroup[] {
  const groups = new Map<VoiceModelTier, VoiceModelOption[]>()
  for (const model of models) {
    const option = describeVoiceModel(model.value)
    const bucket = groups.get(option.tier)
    if (bucket) bucket.push(option)
    else groups.set(option.tier, [option])
  }
  return TIER_ORDER.flatMap((tier) => {
    const items = groups.get(tier)
    return items ? [{ tier, items }] : []
  })
}
