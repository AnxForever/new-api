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
// Message types
import type {
  PronunciationRule,
  SpeechSegmentationMode,
} from './lib/voice/speech-segments'
import type { SpeechFilter } from './lib/voice/speech-text'
import type { VoiceProvider } from './lib/voice/voice-model-options'

export type MessageRole = 'user' | 'assistant' | 'system'

export type MessageStatus = 'loading' | 'streaming' | 'complete' | 'error'

export type PlaygroundMessageLayoutMode = 'alternating' | 'left'

export interface MessageVersion {
  id: string
  content: string
}

export interface Message {
  key: string
  from: MessageRole
  versions: MessageVersion[]
  createdAt?: number
  startedAt?: number
  completedAt?: number
  durationMs?: number
  sources?: { href: string; title: string }[]
  reasoning?: {
    content: string
    duration: number
    startedAt?: number
    completedAt?: number
    durationMs?: number
  }
  isReasoningStreaming?: boolean
  isReasoningComplete?: boolean
  isContentComplete?: boolean
  status?: MessageStatus
  errorCode?: string | null
}

// API payload types
export interface ChatCompletionMessage {
  role: MessageRole
  content: string | ContentPart[]
}

export interface ContentPart {
  type: 'text' | 'image_url'
  text?: string
  image_url?: {
    url: string
  }
}

export interface ChatCompletionRequest {
  model: string
  group?: string
  messages: ChatCompletionMessage[]
  stream: boolean
  temperature?: number
  top_p?: number
  max_tokens?: number
  frequency_penalty?: number
  presence_penalty?: number
  seed?: number
}

export interface ChatCompletionChunk {
  id: string
  object: string
  created: number
  model: string
  choices: Array<{
    index: number
    delta: {
      role?: MessageRole
      content?: string
      reasoning_content?: string | null
      reasoning?: string | null
    }
    finish_reason: string | null
  }>
}

export interface ChatCompletionResponse {
  id: string
  object: string
  created: number
  model: string
  choices: Array<{
    index: number
    message: {
      role: MessageRole
      content: string
      reasoning_content?: string | null
      reasoning?: string | null
    }
    finish_reason: string
  }>
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
  }
}

// Configuration types
export interface PlaygroundConfig {
  model: string
  group: string
  temperature: number
  top_p: number
  max_tokens: number
  frequency_penalty: number
  presence_penalty: number
  seed: number | null
  stream: boolean
}

export interface ParameterEnabled {
  temperature: boolean
  top_p: boolean
  max_tokens: boolean
  frequency_penalty: boolean
  presence_penalty: boolean
  seed: boolean
}

// Model and group options
export interface ModelOption {
  label: string
  value: string
}

export interface GroupOption {
  label: string
  value: string
  ratio: number | string
  desc?: string
}

// Voice mode
export type PlaygroundMode = 'chat' | 'voice'

export interface VoiceOption {
  voice_id: string
  name: string
  labels: {
    gender?: string
    language?: string
    /** Display label only; it never changes how the voice sounds. */
    accent?: string
  }
  aliases?: string[]
  source: 'preset' | 'cloned' | string
  status: string
  provider?: string
  /** Serve this voice through the ElevenLabs official API, which honours
   * square-bracket audio tags such as [whispers]. */
  official?: boolean
  /** The upstream refused this voice until its owner completes voice
   * verification on elevenlabs.io; synthesis keeps failing until then. */
  verification_required?: boolean
  /** Public clones are usable by everyone on the site; private ones only by
   * their owner. Only present for cloned voices. */
  visibility?: 'public' | 'private'
  owned_by_me?: boolean
  can_delete?: boolean
  /** "official" for ElevenLabs instant clones; absent for standard clones.
   * Official clones can be stowed (status "stowed") and restored on demand. */
  engine?: 'official' | string
  /** Tuning an administrator pinned for this voice. The picker applies it on
   * selection so the approved take plays without touching the sliders. */
  default_settings?: {
    stability?: number
    similarity_boost?: number
  }
}

/** Provider account quota plus the caller's own official clone limits. */
export interface OfficialCloneQuota {
  provider?: 'fish'
  account: {
    slots_used: number
    slot_limit: number
    edits_used: number
    edit_limit: number
    reset_unix: number
  }
  user: {
    clones: number
    max_clones: number
    ops_30d: number
    max_ops: number
  }
}

export interface OfficialVoiceCapabilities {
  streaming: boolean
  timestamps: boolean
  audio_tags: boolean
  pronunciation_dictionaries: boolean
  audio_effects: boolean
  speed: boolean
  stability: boolean
  similarity_boost: boolean
  style: boolean
  speaker_boost?: boolean
  /** Fish-backed official catalogs explicitly disable these features. */
  voice_design?: boolean
  music?: boolean
  sound_generation?: boolean
  audio_isolation?: boolean
  voice_changer?: boolean
  realtime_stt?: boolean
}

export interface VoiceCatalog {
  voices: VoiceOption[]
  default_voice_id?: string
  cloned_error?: string
  official_provider?: 'fish' | string
  official_capabilities?: OfficialVoiceCapabilities
}

/** One take from the one-sentence voice design feature. */
export interface DesignVoicePreview {
  audio_base_64: string
  generated_voice_id: string
  media_type?: string
  duration_secs?: number
  language?: string
  text?: string
  signature?: string
  account_id?: string
}

export interface DesignVoicePreviewResponse {
  previews: DesignVoicePreview[]
  /** The description as the server stored it (short prompts are padded). */
  description: string
  /** Which generation model actually ran, when the server reports it. */
  model_id?: string
  previews_left: number
}

export interface VoiceLibraryItem {
  voice_id: string
  name: string
  description?: string
  preview_url?: string
  labels?: {
    gender?: string
    language?: string
    accent?: string
    age?: string
    use_case?: string
  }
  source?: string
  /** Upstream provider behind a library voice; MiniMax voices need their own
   * language and tuning settings. */
  provider?: string
  /** Preview must go through the authenticated proxy instead of a CDN URL. */
  preview_proxied?: boolean
  /** Public Fish voices must carry an explicit upstream commercial license
   * grant before this commercial site may offer or preview them. */
  licensed?: boolean
  /** Served by the official speech channel; selecting it routes synthesis to
   * the official group instead of the shared third-party upstream. */
  official?: boolean
  /** The upstream refused this voice until its owner completes voice
   * verification on elevenlabs.io; synthesis keeps failing until then. */
  verification_required?: boolean
  /** The author charges extra per character for this library voice, so it can
   * only be spoken through `commercial_model` at `commercial_rate` times the
   * normal price. */
  commercial?: boolean
  commercial_rate?: number
  commercial_model?: string
}

export interface VoiceLibraryPage {
  voices: VoiceLibraryItem[]
  page: number
  has_more: boolean
  source: string
  provider?: string
}

export interface VoiceSettings {
  stability: number
  similarityBoost: number
  style: number
  useSpeakerBoost: boolean
  speed: number
  /** MiniMax clone tuning (cloned voices only). */
  pitch: number
  vol: number
  /** ElevenLabs professional clone strength (v4 PVC voices only). */
  cloneStrength?: number
}

/** ElevenLabs audio_effects spec: catalog IDs plus stereo/reverb knobs. */
export interface VoiceAudioEffects {
  filterPresetId?: string
  /** 0 (close) to 1 (far). */
  distance?: number
  /** Reverb space, e.g. `hall`. */
  environmentId?: string
  /** Reverb amount with environmentId, 0–1. */
  sendLevel?: number
  /** Looping ambient bed, e.g. `cafe`. */
  backgroundNoiseId?: string
  /** Stereo position, -1 (left) to 1 (right). */
  pan?: number
}

export interface VoiceConfig {
  model: string
  /** Provider matching model; absent legacy values are inferred from its model ID. */
  provider?: VoiceProvider
  voiceId: string
  /** Provider for the saved voice, preserved when switching speech model. */
  voiceProvider?: VoiceProvider
  autoSpeak: boolean
  settings: VoiceSettings
  /** Official-route audio effects; absent means no post-processing. */
  audioEffects?: VoiceAudioEffects
  speechFilter: SpeechFilter
  libraryVoice?: VoiceLibraryItem
  /** Literal replacements applied before synthesis (e.g. GPT → G P T). */
  pronunciations: PronunciationRule[]
  /**
   * Site pronunciation dictionary applied on the official account (语音-官方
   * only). It stores `dict_id`, so the selection survives reloads while the
   * rules themselves live upstream.
   */
  officialDictionaryId?: string
  segmentChars: number
  segmentationMode: SpeechSegmentationMode
}

/** One rule as the gateway and the speech adapter store it. */
export interface OfficialPronunciationRule {
  string_to_replace: string
  type: 'alias' | 'phoneme'
  alias?: string
  phoneme?: string
  alphabet?: string
  case_sensitive?: boolean
  word_boundaries?: boolean
}

/** A saved dictionary; `dict_id` is the upstream mapping key. */
export interface PronunciationDictionary {
  id: number
  dict_id: string
  name: string
  rules: OfficialPronunciationRule[]
  rule_count: number
  created_at: number
  updated_at: number
}

export interface VoiceGeneration {
  key: string
  /** Server id once the clip is saved to cloud history. */
  id?: string
  text: string
  model: string
  voiceId?: string
  voiceName: string
  /** Blob URL; absent until a cloud clip is fetched for playback. */
  url?: string
  createdAt: number
  segmentIndex?: number
  segmentTotal?: number
  shareToken?: string
}

/** Shape returned by /api/user/voice-generations. */
export interface VoiceGenerationRecord {
  id: string
  text: string
  model: string
  voice_id: string
  voice_name: string
  segment_index: number
  segment_total: number
  share_token?: string
  size_bytes: number
  created_at: number
}
