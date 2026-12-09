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
 * pricing tier or which tuning knobs work. Descriptions are i18n keys.
 */
export type VoiceModelTier =
  | 'preview'
  | 'recommended'
  | 'standard'
  | 'value'
  | 'compat'
  | 'other'

export const VOICE_PROVIDERS = ['elevenlabs', 'minimax', 'capcut'] as const
export type VoiceProvider = (typeof VOICE_PROVIDERS)[number]

/** Synthesis routes. The official route can be served by different upstreams. */
export type VoiceRouteFamily = 'official' | 'minimax' | 'capcut'
export type VoiceUpstreamProvider = 'fish' | 'elevenlabs'

export function getVoiceRouteFamily(
  provider: string | undefined
): VoiceRouteFamily | undefined {
  switch (provider?.trim().toLowerCase()) {
    case 'official':
    case 'fish':
    case 'elevenlabs':
      return 'official'
    case 'minimax':
      return 'minimax'
    case 'capcut':
      return 'capcut'
    default:
      return undefined
  }
}

/** Upstream identity is independent from the route used to submit a job. */
export function getVoiceUpstreamProvider(
  provider: string | undefined
): VoiceUpstreamProvider | undefined {
  switch (provider?.trim().toLowerCase()) {
    case 'fish':
      return 'fish'
    case 'elevenlabs':
      return 'elevenlabs'
    default:
      return undefined
  }
}

/** Both known identities must belong to the same route family; missing or unknown values do not match. */
export function voiceProvidersMatch(
  routeProvider: string | undefined,
  voiceProvider: string | undefined
): boolean {
  if (!routeProvider || !voiceProvider) return false
  const routeFamily = getVoiceRouteFamily(routeProvider)
  const voiceFamily = getVoiceRouteFamily(voiceProvider)
  if (routeFamily && voiceFamily) return routeFamily === voiceFamily
  return routeProvider === voiceProvider
}

/** Library tabs. `official` browses the paid official account; it is a
 * separate tab because selecting one switches synthesis to that channel. */
export const LIBRARY_SOURCES = [
  'official',
  'shared',
  'default',
  'catalog',
  'minimax',
  'capcut',
] as const
export type LibrarySource = (typeof LIBRARY_SOURCES)[number]

export function isOfficialVoice(item: {
  official?: boolean
  source?: string
}): boolean {
  return item.official === true || item.source === 'official'
}

/** Site group names for the two speech routes. */
export const THIRD_PARTY_VOICE_GROUP = '语音-第三方'
export const OFFICIAL_VOICE_GROUP = '语音-官方'
/** Channel 72 exposes exactly these three models. */
export const OFFICIAL_VOICE_MODELS = [
  'eleven-v3',
  'eleven-v4',
  'eleven-v4-turbo',
] as const

/** The official model that sells library voices whose authors charge extra.
 * Channel 72 lists it next to the three flat-price models. */
export const COMMERCIAL_VOICE_MODEL = 'eleven-v4-commercial'

export function isOfficialVoiceModel(model: string): boolean {
  return (OFFICIAL_VOICE_MODELS as readonly string[]).includes(
    model.trim().toLowerCase()
  )
}

export function isCommercialVoiceModel(model: string): boolean {
  return model.trim().toLowerCase() === COMMERCIAL_VOICE_MODEL
}

/** The model a library voice requires. Commercial voices name their own model
 * (the flat-price ones refuse them); every other voice can use any model, and
 * the caller must then leave the commercial model if it was selected.
 * The voice is authoritative even when the picker's cached model list lags:
 * routing is decided by the channel's abilities, not by that list. */
export function requiredVoiceModel(voice: {
  commercial?: boolean
  commercial_model?: string
}): string | undefined {
  if (voice.commercial !== true) return undefined
  const model = voice.commercial_model?.trim()
  return model || undefined
}

/** Default to the official group: it is where keys are created without a
 * choice, and the only group that renders square-bracket tags, so the studio
 * and a freshly pasted key agree on what the selected voice will do. */
export function preferredSpeechGroup(
  groups: readonly { value: string }[]
): string | undefined {
  return (
    groups.find((group) => group.value === OFFICIAL_VOICE_GROUP)?.value ??
    groups.find((group) => group.value !== THIRD_PARTY_VOICE_GROUP)?.value
  )
}

export interface VoiceProviderOption {
  value: VoiceProvider
  label: string
}

export interface AvailableVoiceModel {
  value: string
  label?: string
}

export interface VoiceSpeedRange {
  min: number
  max: number
}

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

const MINIMAX_MODEL_META: Record<string, VoiceModelMeta> = {
  'speech-2.8-hd': {
    label: 'Speech 2.8 HD',
    description: 'Highest-quality MiniMax speech model.',
    tier: 'standard',
  },
  'speech-2.8-turbo': {
    label: 'Speech 2.8 Turbo',
    description: 'Faster MiniMax speech model.',
    tier: 'value',
  },
  'speech-2.6-hd': {
    label: 'Speech 2.6 HD',
    description: 'High-definition MiniMax speech.',
    tier: 'standard',
  },
  'speech-2.6-turbo': {
    label: 'Speech 2.6 Turbo',
    description: 'Faster MiniMax 2.6 speech.',
    tier: 'value',
  },
  'speech-2.5-hd-preview': {
    label: 'Speech 2.5 HD Preview',
    description: 'Preview model. Availability may change.',
    tier: 'preview',
  },
  'speech-2.5-turbo-preview': {
    label: 'Speech 2.5 Turbo Preview',
    description: 'Preview model. Availability may change.',
    tier: 'preview',
  },
  'speech-02-hd': {
    label: 'Speech 02 HD',
    description: 'Stable high-definition MiniMax speech.',
    tier: 'standard',
  },
  'speech-02-turbo': {
    label: 'Speech 02 Turbo',
    description: 'Stable turbo MiniMax speech.',
    tier: 'value',
  },
  'speech-01-hd': {
    label: 'Speech 01 HD',
    description: 'Original high-definition MiniMax speech model.',
    tier: 'standard',
  },
  'speech-01-turbo': {
    label: 'Speech 01 Turbo',
    description: 'Original turbo MiniMax speech model.',
    tier: 'value',
  },
}

const PROVIDER_LABELS: Record<VoiceProvider, string> = {
  elevenlabs: 'ElevenLabs',
  minimax: 'MiniMax',
  capcut: 'CapCut',
}

// Vibi accepts these upstream IDs in its TTS ratios table. Keep this an exact
// allowlist: ElevenLabs' `*_sts_v2` IDs are voice conversion models and do not
// belong in the synchronous text-to-speech picker.

export const VOICE_PROVIDER_OPTIONS: readonly VoiceProviderOption[] =
  VOICE_PROVIDERS.map((value) => ({
    value,
    label: PROVIDER_LABELS[value],
  }))

/** Infer a provider only from a model id that the server made available. */
export function getVoiceProviderForModel(
  value: string
): VoiceProvider | undefined {
  const id = value.trim().toLowerCase()
  if (id.startsWith('speech-')) return 'minimax'
  if (id === 'capcut') return 'capcut'
  if (
    id.startsWith('eleven-') ||
    id === 'tts-1' ||
    id === 'tts-1-hd' ||
    id === 'gpt-4o-mini-tts'
  ) {
    return 'elevenlabs'
  }
  return undefined
}

/** Match the ranges the Vibi shim accepts for each selected backend. */
export function getVoiceSpeedRange(
  provider: VoiceProvider | undefined
): VoiceSpeedRange {
  if (provider === 'minimax' || provider === 'capcut') {
    return { min: 0.5, max: 2 }
  }
  return { min: 0.7, max: 1.2 }
}

export function getVoiceProviders(
  models: readonly { value: string }[]
): VoiceProvider[] {
  return VOICE_PROVIDERS.filter((provider) =>
    models.some((model) => getVoiceProviderForModel(model.value) === provider)
  )
}

/** Use provider metadata, known voice id shapes, then a saved-model fallback. */
export function getVoiceProviderForVoice(
  voice: { voice_id: string; source?: string; provider?: string } | undefined,
  fallback?: VoiceProvider
): VoiceProvider | undefined {
  if (!voice) return fallback
  const routeFamily = getVoiceRouteFamily(voice.provider)
  if (routeFamily) {
    return routeFamily === 'official' ? 'elevenlabs' : routeFamily
  }
  // Clone ids are opaque UUIDs minted by whichever adapter served the clone,
  // so the id shape says nothing about the provider. The channel that is
  // serving the selected model owns the clone list and synthesizes it, which
  // is what the fallback (the selected model's provider) already describes.
  if (voice.source === 'cloned') {
    return fallback ?? 'minimax'
  }
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      voice.voice_id
    )
  ) {
    return fallback ?? 'minimax'
  }
  // Bare numeric ids are MiniMax system voices.
  if (/^\d{10,20}$/.test(voice.voice_id)) {
    return 'minimax'
  }
  if (voice.source === 'preset' || voice.source === 'shared') {
    return 'elevenlabs'
  }
  return fallback
}

export function getVoiceProviderLabel(provider: VoiceProvider): string {
  return PROVIDER_LABELS[provider]
}

const MODEL_META: Record<string, VoiceModelMeta> = {
  'eleven-flash-v2.5': {
    label: 'Flash v2.5',
    description: 'Low latency and half price — best for chat narration.',
    tier: 'recommended',
  },
  'eleven-v4': {
    label: 'v4',
    description: 'Most expressive; tune with stability and similarity.',
    tier: 'standard',
  },
  'eleven-v4-commercial': {
    label: 'v4 Commercial · 3×',
    description:
      'For library voices whose authors charge a commercial fee (3× price).',
    tier: 'standard',
  },
  'eleven-v3': {
    label: 'v3',
    description: 'Emotionally rich; style and speed can be tuned.',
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
    description: 'Cheaper v4 tier; stability and similarity only.',
    tier: 'value',
  },
  'eleven-v3-conversational': {
    label: 'v3 Conversational',
    description: 'Conversational delivery.',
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
  'preview',
  'compat',
  'other',
]

export function describeVoiceModel(value: string): VoiceModelOption {
  const normalized = value.trim().toLowerCase()
  const meta = MINIMAX_MODEL_META[normalized] ?? MODEL_META[normalized]
  if (!meta) {
    return { value, label: value, description: '', tier: 'other' }
  }
  return { value, ...meta }
}

export interface VoiceModelGroup {
  tier: VoiceModelTier
  items: VoiceModelOption[]
}

/** Groups only models in the provider family returned by the server. */
export function groupVoiceModels(
  models: readonly AvailableVoiceModel[],
  provider?: VoiceProvider
): VoiceModelGroup[] {
  const groups = new Map<VoiceModelTier, VoiceModelOption[]>()
  const visible = provider ? listVoiceModels(models, provider) : models
  for (const model of visible) {
    const knownModel = describeVoiceModel(model.value)
    const option = {
      ...knownModel,
      label: model.label ?? knownModel.label,
    }
    const bucket = groups.get(option.tier)
    if (bucket) bucket.push(option)
    else groups.set(option.tier, [option])
  }
  return TIER_ORDER.flatMap((tier) => {
    const items = groups.get(tier)
    return items ? [{ tier, items }] : []
  })
}

/** Keeps unknown channel models out of provider choices without dropping them. */
export function listVoiceModels<T extends AvailableVoiceModel>(
  models: readonly T[],
  provider: VoiceProvider
): T[] {
  return models.filter(
    (model) => getVoiceProviderForModel(model.value) === provider
  )
}

/** Choose a reasonable default from the live list, falling back to its order. */
export function preferredVoiceModel(
  models: readonly { value: string }[],
  provider: VoiceProvider
): string | undefined {
  const preferred: Record<VoiceProvider, string> = {
    elevenlabs: 'eleven-flash-v2.5',
    minimax: 'speech-2.8-turbo',
    capcut: 'capcut',
  }
  const available = listVoiceModels(models, provider)
  return (
    available.find((item) => item.value === preferred[provider])?.value ??
    available[0]?.value
  )
}

/** Preserve every other voice setting when the user switches providers. */
export function switchVoiceProvider<T extends { model: string }>(
  config: T,
  models: readonly { value: string }[],
  provider: VoiceProvider
): (T & { model: string; provider: VoiceProvider }) | T {
  const model = preferredVoiceModel(models, provider)
  if (!model) return config
  return { ...config, model, provider }
}

/** Assign known provider-specific voice entries without guessing unknown ones. */
export function providerForVoice(
  voice: { voice_id: string; source?: string; provider?: string } | undefined,
  fallback?: VoiceProvider
): VoiceProvider | undefined {
  if (!voice) return fallback
  const routeFamily = getVoiceRouteFamily(voice.provider)
  if (routeFamily) {
    return routeFamily === 'official' ? 'elevenlabs' : routeFamily
  }
  if (
    voice.source === 'cloned' ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      voice.voice_id
    ) ||
    /^\d{10,20}$/.test(voice.voice_id)
  ) {
    return 'minimax'
  }
  if (voice.source === 'preset' || voice.source === 'shared') {
    return 'elevenlabs'
  }
  return fallback
}

/** Library APIs and previews have different sources and settings per provider. */
export function librarySourcesForProvider(
  provider: VoiceProvider
): LibrarySource[] {
  if (provider === 'minimax') return ['minimax']
  if (provider === 'capcut') return ['capcut']
  // `official` and `catalog` read the same `default` upstream list: `official`
  // keeps the account voices, `catalog` keeps the Vibi presets that the
  // third-party route can synthesize. `shared` is the ElevenLabs community
  // library: the official key speaks those voices without adding them to the
  // account, so the official group can offer every one at the flat price.
  return ['official', 'shared', 'catalog']
}
