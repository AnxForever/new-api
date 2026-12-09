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

import { claimActivePlayback } from '@/hooks/use-audio-playback'
import { api, getCommonHeaders, refreshAuthentication } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'

import { API_ENDPOINTS } from './constants'
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  DesignVoicePreviewResponse,
  ModelOption,
  GroupOption,
  OfficialCloneQuota,
  OfficialPronunciationRule,
  PronunciationDictionary,
  VoiceAudioEffects,
  VoiceCatalog,
  VoiceGenerationRecord,
  VoiceLibraryPage,
  VoiceSettings,
} from './types'

/**
 * Send chat completion request (non-streaming)
 */
export async function sendChatCompletion(
  payload: ChatCompletionRequest,
  signal?: AbortSignal
): Promise<ChatCompletionResponse> {
  const res = await api.post(API_ENDPOINTS.CHAT_COMPLETIONS, payload, {
    signal,
    skipErrorHandler: true,
  } as Record<string, unknown>)
  return res.data
}

/**
 * Get user available models
 */
export async function getUserModels(
  group: string,
  purpose: 'chat' | 'audio' = 'chat'
): Promise<ModelOption[]> {
  const res = await api.get(API_ENDPOINTS.USER_MODELS, {
    // Chat and voice are separate pickers: the chat picker hides audio-only
    // (TTS) models, the voice picker shows nothing else.
    params: { group, purpose },
  })
  const { data } = res
  requireServerSuccess(data)

  if (!data.success || !Array.isArray(data.data)) {
    return []
  }

  return data.data.map((model: string) => ({
    label: model,
    value: model,
  }))
}

/**
 * Voice catalog of the channel serving `model` (presets + cloned voices).
 */
export async function getUserVoices(
  model: string,
  group: string
): Promise<VoiceCatalog> {
  const res = await api.get(API_ENDPOINTS.USER_VOICES, {
    params: { model, group },
  })
  const data = res.data?.data as VoiceCatalog | undefined
  return {
    voices: Array.isArray(data?.voices) ? data.voices : [],
    default_voice_id: data?.default_voice_id,
    cloned_error: data?.cloned_error,
    official_provider: data?.official_provider,
    official_capabilities: data?.official_capabilities,
  }
}

/** One selectable entry of the audio-effects catalog (id, name, description). */
export interface AudioEffectsCatalogEntry {
  id: string
  name: string
  description: string
}

export interface AudioEffectsCatalog {
  filter_presets: AudioEffectsCatalogEntry[]
  environments: AudioEffectsCatalogEntry[]
  background_noises: AudioEffectsCatalogEntry[]
}

/**
 * The official audio-effects catalog: the filter presets, reverb spaces and
 * background noises the speech request's `audio_effects` spec can reference.
 */
export async function getAudioEffectsCatalog(): Promise<AudioEffectsCatalog> {
  const res = await api.get(API_ENDPOINTS.USER_AUDIO_EFFECTS_CATALOG)
  const data = (res.data?.data ?? {}) as Partial<AudioEffectsCatalog>
  const entries = (value: unknown): AudioEffectsCatalogEntry[] =>
    Array.isArray(value)
      ? value.filter(
          (item): item is AudioEffectsCatalogEntry =>
            !!item &&
            typeof item === 'object' &&
            typeof (item as AudioEffectsCatalogEntry).id === 'string'
        )
      : []
  return {
    filter_presets: entries(data.filter_presets),
    environments: entries(data.environments),
    background_noises: entries(data.background_noises),
  }
}

/**
 * Browse the upstream ElevenLabs voice libraries (premade or community).
 * Shared voices are paged from 0; `has_more` drives the "load more" button.
 */
export async function getUserVoiceLibrary(
  params: {
    model: string
    group: string
    source: 'default' | 'shared' | 'minimax' | 'capcut'
    search?: string
    gender?: string
    language?: string
    page?: number
    pageSize?: number
  },
  signal?: AbortSignal
): Promise<VoiceLibraryPage> {
  const res = await api.get(API_ENDPOINTS.USER_VOICE_LIBRARY, {
    params: {
      model: params.model,
      group: params.group,
      source: params.source,
      search: params.search || undefined,
      gender: params.gender || undefined,
      language: params.language || undefined,
      page: params.page ?? 0,
      page_size: params.pageSize ?? 30,
    },
    signal,
    // React Query owns deduplication; a cancelled request must not be reused
    // by a new observer through the shared HTTP client's in-flight map.
    disableDuplicate: true,
    skipBusinessError: true,
    skipErrorHandler: true,
  })
  if (res.data?.success === false) {
    throw new Error(res.data.message || 'Unable to load voice library')
  }
  const data = res.data?.data as Partial<VoiceLibraryPage> | undefined
  return {
    voices: Array.isArray(data?.voices) ? data.voices : [],
    page: data?.page ?? params.page ?? 0,
    has_more: data?.has_more === true,
    source: data?.source ?? params.source,
  }
}

/**
 * Submit an audio sample for voice cloning. The upstream returns a processing
 * record; the catalog poll picks it up once it is ready.
 */
export async function cloneUserVoice(
  model: string,
  group: string,
  form: FormData,
  visibility: 'public' | 'private'
): Promise<{ id: string }> {
  const res = await api.post(API_ENDPOINTS.USER_VOICE_CLONE, form, {
    params: { model, group, visibility },
    timeout: 120_000,
  })
  requireServerSuccess(res.data)
  // 上游有的实现返回 id，有的返回 voice_id；统一成一个字段给调用方。
  const data = (res.data?.data ?? {}) as { id?: string; voice_id?: string }
  return { id: data.id || data.voice_id || '' }
}

/**
 * Clone a voice through the official ElevenLabs account. The voice is ready
 * when this returns; `consent` must be true when the voice is public.
 */
export async function cloneOfficialVoice(
  model: string,
  group: string,
  form: FormData
): Promise<{ id: string }> {
  const file = form.get('file')
  if (!(file instanceof Blob)) {
    throw new Error('Could not create the clone. Try again.')
  }
  const params: Record<string, string> = { model, group }
  for (const key of ['name', 'visibility', 'language_tag', 'gender', 'accent', 'consent']) {
    const value = form.get(key)
    if (typeof value === 'string' && value) params[key] = value
  }
  if (file instanceof File) params.filename = file.name
  // Read the bytes before opening the request. Some mobile browsers expose a
  // readable preview for a lazy File but fail while serializing that same File
  // into FormData. A raw body also avoids multipart boundary handling entirely.
  const sample = new Blob([await file.arrayBuffer()], {
    type: file.type || 'application/octet-stream',
  })
  const res = await api.post(API_ENDPOINTS.USER_VOICE_OFFICIAL, sample, {
    params,
    headers: { 'Content-Type': sample.type },
    timeout: 120_000,
  })
  requireServerSuccess(res.data)
  const data = (res.data?.data ?? {}) as { id?: string; voice_id?: string }
  return { id: data.voice_id || data.id || '' }
}

/** The extra knobs the design endpoint understands, all optional. */
export interface DesignVoiceOptions {
  /** `eleven_ttv_v3` (default), `eleven_multilingual_ttv_v2`, or Fish `voice-design-1`. */
  model_id?: string
  reference_text?: string
  language?: string
  n?: number
  speed?: number
  num_step?: number
  instruct_guidance_scale?: number
  guidance_scale?: number
  loudness?: number
  seed?: number
  should_enhance?: boolean
  /** Only `eleven_multilingual_ttv_v2` accepts this. */
  quality?: number
  /** Base64 audio (with or without a data: prefix); v3 only. */
  reference_audio_base64?: string
  /** How strongly the reference clip pulls on the result, 0..1; needs a clip. */
  prompt_strength?: number
}

/**
 * One-sentence voice design: describe the voice, get a few takes back. Nothing
 * is saved until one of them is chosen.
 */
export async function previewDesignVoice(
  model: string,
  group: string,
  description: string,
  options: DesignVoiceOptions = {}
): Promise<DesignVoicePreviewResponse> {
  const res = await api.post(
    API_ENDPOINTS.USER_VOICE_DESIGN_PREVIEWS,
    { description, ...options },
    { params: { model, group }, timeout: 120_000 }
  )
  const body = requireServerSuccess(res.data)
  const data = (body?.data ?? body) as
    | Partial<DesignVoicePreviewResponse>
    | undefined
  return {
    previews: Array.isArray(data?.previews) ? data.previews : [],
    description: data?.description || description,
    model_id: data?.model_id,
    previews_left:
      typeof data?.previews_left === 'number' ? data.previews_left : 0,
  }
}

/**
 * Remix one of the caller's own official voices: same person, different age,
 * tone or energy. Saving reuses createDesignVoice.
 */
export async function previewRemixVoice(
  model: string,
  group: string,
  voiceId: string,
  description: string,
  options: Omit<
    DesignVoiceOptions,
    'model_id' | 'quality' | 'reference_audio_base64'
  > = {}
): Promise<DesignVoicePreviewResponse> {
  const res = await api.post(
    API_ENDPOINTS.USER_VOICE_DESIGN_REMIXES,
    { voice_id: voiceId, description, ...options },
    { params: { model, group }, timeout: 120_000 }
  )
  const body = requireServerSuccess(res.data)
  const data = (body?.data ?? body) as
    | Partial<DesignVoicePreviewResponse>
    | undefined
  return {
    previews: Array.isArray(data?.previews) ? data.previews : [],
    description: data?.description || description,
    model_id: data?.model_id,
    previews_left:
      typeof data?.previews_left === 'number' ? data.previews_left : 0,
  }
}

/** Save one design take as a permanent official voice the caller owns. */
export async function createDesignVoice(
  model: string,
  group: string,
  params: {
    name: string
    description: string
    generated_voice_id: string
    language?: string
    audio_base_64?: string
    reference_text?: string
    design_signature?: string
    design_account_id?: string
  }
): Promise<{ id: string }> {
  const res = await api.post(API_ENDPOINTS.USER_VOICE_DESIGN, params, {
    params: { model, group },
    timeout: 120_000,
  })
  requireServerSuccess(res.data)
  const data = (res.data?.data ?? {}) as { id?: string; voice_id?: string }
  return { id: data.voice_id || data.id || '' }
}
export async function getOfficialCloneQuota(
  model: string,
  group: string
): Promise<OfficialCloneQuota> {
  const res = await api.get(API_ENDPOINTS.USER_VOICE_OFFICIAL_QUOTA, {
    params: { model, group },
    skipErrorHandler: true,
  })
  const body = requireServerSuccess(res.data)
  // 兼容带 success/data 外壳和直接返回两种写法。
  const data = (body?.data ?? body) as Partial<OfficialCloneQuota> | undefined
  if (!data?.account || !data?.user) {
    throw new Error('Unable to load official clone quota')
  }
  return data as OfficialCloneQuota
}

/** Rebuild a standard clone on the official account from a sample the voice
 * itself speaks. Spends an official slot and one monthly create. */
export async function promoteVoiceToOfficial(
  model: string,
  group: string,
  voiceId: string
): Promise<{ id: string }> {
  const res = await api.post(
    `/api/user/voices/${encodeURIComponent(voiceId)}/promote-official`,
    {},
    { params: { model, group }, timeout: 240_000 }
  )
  requireServerSuccess(res.data)
  const data = (res.data?.data ?? {}) as { voice_id?: string; id?: string }
  return { id: data.voice_id || data.id || '' }
}

/** Rebuild a stowed official clone from its saved recording. */
export async function restoreUserVoice(
  model: string,
  group: string,
  voiceId: string
): Promise<void> {
  const res = await api.post(
    `${API_ENDPOINTS.USER_VOICES}/${encodeURIComponent(voiceId)}/restore`,
    undefined,
    { params: { model, group }, timeout: 120_000 }
  )
  requireServerSuccess(res.data)
}

/** Rename an official clone and, optionally, update its display labels.
 * The recording, the voice id and the slot it holds all stay the same. */
export async function renameUserVoice(
  model: string,
  group: string,
  voiceId: string,
  name: string,
  labels?: { language_tag?: string; gender?: string; accent?: string }
): Promise<void> {
  const res = await api.post(
    `${API_ENDPOINTS.USER_VOICES}/${encodeURIComponent(voiceId)}/rename`,
    { name, ...labels },
    { params: { model, group } }
  )
  requireServerSuccess(res.data)
}

/**
 * Put an official clone away. It stops counting against the caller's slots but
 * keeps its recording, so Enable can bring it back later.
 */
export async function stowUserVoice(
  model: string,
  group: string,
  voiceId: string
): Promise<void> {
  const res = await api.post(
    `${API_ENDPOINTS.USER_VOICES}/${encodeURIComponent(voiceId)}/stow`,
    undefined,
    { params: { model, group }, timeout: 60_000 }
  )
  requireServerSuccess(res.data)
}

/**
 * Toggle a cloned voice between public and private. Going public carries the
 * owner's consent, which the UI collects before calling this.
 */
export async function updateUserVoiceVisibility(
  model: string,
  group: string,
  voiceId: string,
  visibility: 'public' | 'private'
): Promise<void> {
  const res = await api.post(
    `${API_ENDPOINTS.USER_VOICES}/${encodeURIComponent(voiceId)}/visibility`,
    visibility === 'public' ? { visibility, consent: true } : { visibility },
    { params: { model, group } }
  )
  requireServerSuccess(res.data)
}

export async function deleteUserVoice(
  model: string,
  group: string,
  voiceId: string
): Promise<void> {
  const res = await api.delete(
    `${API_ENDPOINTS.USER_VOICES}/${encodeURIComponent(voiceId)}`,
    {
      params: { model, group },
    }
  )
  requireServerSuccess(res.data)
}

/**
 * Site pronunciation dictionaries. Rules are stored on the shared official
 * account, so the list is fetched from the gateway rather than localStorage.
 */
export async function listPronunciationDictionaries(
  model: string,
  group: string
): Promise<PronunciationDictionary[]> {
  const res = await api.get('/api/user/pronunciation-dictionaries', {
    params: { model, group },
    skipErrorHandler: true,
  })
  const body = requireServerSuccess(res.data)
  const data = (body?.data ?? body) as { items?: PronunciationDictionary[] }
  return Array.isArray(data?.items) ? data.items : []
}

export async function savePronunciationDictionary(
  model: string,
  group: string,
  payload: {
    id?: number
    name: string
    rules: OfficialPronunciationRule[]
  }
): Promise<PronunciationDictionary> {
  const body = { name: payload.name, rules: payload.rules }
  const res = payload.id
    ? await api.post(
        `/api/user/pronunciation-dictionaries/${payload.id}/rules`,
        body,
        { params: { model, group }, timeout: 120_000 }
      )
    : await api.post('/api/user/pronunciation-dictionaries', body, {
        params: { model, group },
        timeout: 120_000,
      })
  const result = requireServerSuccess(res.data)
  return (result?.data ?? result) as PronunciationDictionary
}

export async function deletePronunciationDictionary(
  model: string,
  group: string,
  id: number
): Promise<void> {
  const res = await api.delete(`/api/user/pronunciation-dictionaries/${id}`, {
    params: { model, group },
    timeout: 60_000,
  })
  requireServerSuccess(res.data)
}

/** Generate speech through the dashboard session. Returns the audio blob. */
export async function synthesizeSpeech(
  model: string,
  input: string,
  voice: string,
  settings?: Partial<VoiceSettings>,
  language?: string,
  provider?: string,
  group?: string,
  dictionaryIds?: string[],
  effects?: VoiceAudioEffects,
  signal?: AbortSignal
): Promise<Blob> {
  const payload = buildSpeechPayload(
    model,
    input,
    voice,
    settings,
    language,
    provider,
    group,
    dictionaryIds,
    effects
  )
  const res = await api.post(API_ENDPOINTS.SPEECH, payload, {
    responseType: 'blob',
    skipErrorHandler: true,
    signal,
    timeout: 180_000,
  })
  return res.data as Blob
}

function buildSpeechPayload(
  model: string,
  input: string,
  voice: string,
  settings?: Partial<VoiceSettings>,
  language?: string,
  provider?: string,
  group?: string,
  dictionaryIds?: string[],
  effects?: VoiceAudioEffects
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model,
    input,
    voice,
    response_format: 'mp3',
  }
  if (language) payload.language = language
  if (provider) payload.metadata = { provider }
  if (group) payload.group = group
  if (dictionaryIds && dictionaryIds.length > 0) {
    payload.pronunciation_dictionary_ids = dictionaryIds
  }
  if (settings) {
    const voiceSettings: Record<string, number | boolean> = {}
    if (settings.stability !== undefined) {
      voiceSettings.stability = settings.stability
    }
    if (settings.similarityBoost !== undefined) {
      voiceSettings.similarity_boost = settings.similarityBoost
    }
    if (settings.style !== undefined) voiceSettings.style = settings.style
    if (settings.useSpeakerBoost !== undefined) {
      voiceSettings.use_speaker_boost = settings.useSpeakerBoost
    }
    if (settings.speed !== undefined) voiceSettings.speed = settings.speed
    if (settings.pitch !== undefined) voiceSettings.pitch = settings.pitch
    if (settings.vol !== undefined) voiceSettings.vol = settings.vol
    if (settings.cloneStrength !== undefined) {
      voiceSettings.clone_strength = settings.cloneStrength
    }
    payload.voice_settings = voiceSettings
  }
  if (effects) {
    const spec: Record<string, string | number> = {}
    if (effects.filterPresetId) spec.filter_preset_id = effects.filterPresetId
    if (effects.distance !== undefined) spec.distance = effects.distance
    if (effects.environmentId) spec.environment_id = effects.environmentId
    if (effects.environmentId && effects.sendLevel !== undefined) {
      spec.send_level = effects.sendLevel
    }
    if (effects.backgroundNoiseId) {
      spec.background_noise_id = effects.backgroundNoiseId
    }
    if (effects.pan !== undefined) spec.pan = effects.pan
    if (Object.keys(spec).length > 0) {
      payload.audio_effects = spec
    }
  }
  return payload
}

export interface SpeechStreamResult {
  blob: Blob
  /** True when the audio already played through MediaSource during download. */
  playedLive: boolean
}

/**
 * Stream the official speech route as it renders: fetch returns chunked
 * audio, MediaSource plays it live, and the finished clip is returned as a
 * Blob for the generation history. Falls back to a plain download whenever
 * the response is not a streamable audio body or MediaSource cannot play
 * mp3, so the caller sees the same contract either way.
 */
export async function synthesizeSpeechStream(
  model: string,
  input: string,
  voice: string,
  settings?: Partial<VoiceSettings>,
  language?: string,
  provider?: string,
  group?: string,
  dictionaryIds?: string[],
  effects?: VoiceAudioEffects,
  signal?: AbortSignal
): Promise<SpeechStreamResult> {
  const payload = buildSpeechPayload(
    model,
    input,
    voice,
    settings,
    language,
    provider,
    group,
    dictionaryIds,
    effects
  )
  payload.stream_format = 'chunked'
  const body = JSON.stringify(payload)
  // The dashboard authenticates the speech route through the access token
  // header, never through cookies alone, so this request must carry the same
  // Authorization header the axios client sends, and recover from an expired
  // token the same way: refresh once, replay once.
  const post = (headers: Record<string, string>) =>
    fetch(API_ENDPOINTS.SPEECH, {
      method: 'POST',
      credentials: 'include',
      headers,
      body,
      signal,
    })
  let res = await post(getCommonHeaders())
  if (res.status === 401) {
    const outcome = await refreshAuthentication()
    if (outcome.kind === 'authenticated') {
      res = await post({
        ...getCommonHeaders(),
        Authorization: `Bearer ${outcome.bundle.access_token}`,
      })
    } else if (outcome.kind === 'transient_error') {
      throw speechStatusError(outcome.status ?? 0)
    } else {
      throw speechStatusError(401)
    }
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw speechStatusError(res.status, text)
  }
  const contentType = res.headers.get('Content-Type') ?? ''
  const chunks: BlobPart[] = []
  const streamable =
    contentType.startsWith('audio/') &&
    res.body !== null &&
    typeof MediaSource !== 'undefined' &&
    MediaSource.isTypeSupported('audio/mpeg')
  if (!streamable) {
    const blob = await res.blob()
    return { blob, playedLive: false }
  }

  const mediaSource = new MediaSource()
  const audio = new Audio()
  const objectUrl = URL.createObjectURL(mediaSource)
  audio.src = objectUrl
  let playedLive = true
  // Claim the global single-playback slot before the download, so library
  // previews and other generations stop instead of talking over the stream.
  claimActivePlayback(() => {
    audio.pause()
    audio.removeAttribute('src')
    URL.revokeObjectURL(objectUrl)
  })
  audio.addEventListener('ended', () => URL.revokeObjectURL(objectUrl))
  // Playing must start inside the user activation the click still carries;
  // a refusal here just means the usual click-to-play on the history card.
  audio.play().catch(() => {
    playedLive = false
  })

  const cleanup = () => {
    audio.pause()
    audio.removeAttribute('src')
    URL.revokeObjectURL(objectUrl)
  }

  try {
    await new Promise<void>((resolve, reject) => {
      mediaSource.addEventListener('sourceopen', () => resolve(), {
        once: true,
      })
      window.setTimeout(() => reject(new Error('media source timeout')), 5_000)
    })
    const sourceBuffer = mediaSource.addSourceBuffer('audio/mpeg')
    const reader = res.body?.getReader()
    if (!reader) {
      // Unreachable when streamable passed, but keep the fallback honest.
      cleanup()
      const blob = await res.blob()
      return { blob, playedLive: false }
    }
    let appendChain: Promise<void> = Promise.resolve()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      // Each read hands over its own buffer, so the Blob part and the
      // SourceBuffer append can share it without a copy.
      chunks.push(value)
      appendChain = appendChain.then(
        () =>
          new Promise<void>((resolve) => {
            const done_ = () => resolve()
            sourceBuffer.addEventListener('updateend', done_, { once: true })
            sourceBuffer.addEventListener('error', done_, { once: true })
            try {
              sourceBuffer.appendBuffer(value)
            } catch {
              // The source was ended or detached mid-download; the finished
              // Blob below still plays from the history card.
              resolve()
            }
          })
      )
    }
    await appendChain
    if (mediaSource.readyState === 'open') {
      mediaSource.endOfStream()
    }
    const blob = new Blob(chunks, { type: 'audio/mpeg' })
    if (!playedLive) {
      cleanup()
    }
    return { blob, playedLive }
  } catch (error) {
    cleanup()
    throw error
  }
}

const HAN = /[\u4e00-\u9fff]/

/**
 * Carry the HTTP status on the thrown error, the way an axios failure does, so
 * `describeSpeechError` can tell a sign-in problem from a busy upstream.
 */
function speechStatusError(status: number, body = ''): Error {
  const error = new Error(
    messageFromBody(body) || `speech failed (${status})`
  ) as Error & { response: { status: number; data: string } }
  error.response = { status, data: body }
  return error
}

function messageFromBody(body: unknown): string {
  if (typeof body === 'string') {
    const text = body.trim()
    if (!text) return ''
    try {
      return messageFromBody(JSON.parse(text))
    } catch {
      // An HTML error page (nginx, Cloudflare) is not a message.
      return text.startsWith('<') ? '' : text
    }
  }
  if (body && typeof body === 'object') {
    const parsed = body as {
      error?: { message?: string } | string
      message?: string
    }
    const nested =
      typeof parsed.error === 'string' ? parsed.error : parsed.error?.message
    return (nested || parsed.message || '').trim()
  }
  return ''
}

/**
 * Status-based wording for errors whose own text is not Chinese. Users are
 * beginners on phones: say whether it is their fault and what to tap next,
 * never the upstream English.
 */
function speechErrorFallback(status: number | undefined, code: string): string {
  const t = i18next.t.bind(i18next)
  if (code === 'ERR_CANCELED') return t('Generation was stopped.')
  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT') {
    return t(
      'The voice service took too long to answer. Wait a moment and try again; long text is quicker in shorter pieces.'
    )
  }
  if (!status) {
    return t(
      'Could not reach the server. Check your network connection and try again.'
    )
  }
  if (status === 401) return t('You are signed out. Sign in again and retry.')
  if (status === 402 || status === 403) {
    return t(
      'Your balance or permissions do not cover this. Top up or check your token group, then try again.'
    )
  }
  if (status === 413) {
    return t('This text is too long for one go. Split it into shorter pieces.')
  }
  if (status === 429) {
    return t(
      'Too many requests right now. Wait about 10 seconds and try again.'
    )
  }
  if (status >= 500) {
    return t(
      'The voice service had a problem on its side, not yours. Wait about 10 seconds and try again; if it keeps failing, pick another voice.'
    )
  }
  return t(
    'The voice service did not accept this request. Make sure the text is not empty, pick the voice from the list, and try again.'
  )
}

function errorCodeFromBody(body: unknown): string {
  let parsed = body
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return ''
    }
  }
  const error = (parsed as { error?: { code?: unknown } } | null)?.error
  return typeof error?.code === 'string' ? error.code : ''
}

/**
 * Upstream errors arrive as a JSON error blob because the request asks for
 * binary audio. Pull a readable message out of it; anything that is not
 * already Chinese is replaced with a plain-language explanation.
 * `needsTopUp` marks a relay balance that ran out, so callers can offer the
 * wallet right away.
 */
export async function explainSpeechError(
  error: unknown
): Promise<{ message: string; needsTopUp: boolean }> {
  const err = error as {
    code?: string
    message?: string
    response?: { data?: unknown; status?: number }
  }
  const response = err?.response
  let data = response?.data
  if (data instanceof Blob) {
    try {
      data = await data.text()
    } catch {
      data = ''
    }
  }
  const needsTopUp =
    response?.status === 402 ||
    errorCodeFromBody(data) === 'insufficient_user_quota'
  const message = messageFromBody(data) || (response ? '' : err?.message || '')
  if (message && HAN.test(message)) return { message, needsTopUp }
  return {
    message: speechErrorFallback(response?.status, err?.code || ''),
    needsTopUp,
  }
}

export async function describeSpeechError(error: unknown): Promise<string> {
  return (await explainSpeechError(error)).message
}

/**
 * Get user groups
 */
export async function getUserGroups(): Promise<GroupOption[]> {
  const res = await api.get(API_ENDPOINTS.USER_GROUPS, {
    params: { include_voice: 1 },
  })
  const { data } = res
  requireServerSuccess(data)

  if (!data.success || !data.data) {
    return []
  }

  const groupData = data.data as Record<
    string,
    { desc: string; ratio: number | string }
  >

  // label is for button display (name only); desc is for dropdown content
  return Object.entries(groupData).map(([group, info]) => ({
    label: group,
    value: group,
    ratio: info.ratio,
    desc: info.desc,
  }))
}

/**
 * Saved speech clips for the current user. Metadata only; audio is downloaded
 * separately so the list stays cheap and can be fetched on every visit.
 */
export async function listVoiceGenerations(): Promise<VoiceGenerationRecord[]> {
  const res = await api.get(API_ENDPOINTS.USER_VOICE_GENERATIONS, {
    skipBusinessError: true,
    skipErrorHandler: true,
    disableDuplicate: true,
  })
  requireServerSuccess(res.data)
  const data = res.data?.data
  if (!Array.isArray(data)) return []
  const records: VoiceGenerationRecord[] = []
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Partial<VoiceGenerationRecord>
    if (typeof item.id !== 'string' || !item.id) continue
    records.push({
      id: item.id,
      text: typeof item.text === 'string' ? item.text : '',
      model: typeof item.model === 'string' ? item.model : '',
      voice_id: typeof item.voice_id === 'string' ? item.voice_id : '',
      voice_name: typeof item.voice_name === 'string' ? item.voice_name : '',
      segment_index: Number(item.segment_index) || 0,
      segment_total: Number(item.segment_total) || 0,
      share_token:
        typeof item.share_token === 'string' ? item.share_token : undefined,
      size_bytes: Number(item.size_bytes) || 0,
      created_at: Number(item.created_at) || 0,
    })
  }
  return records
}

export interface SaveVoiceGenerationInput {
  blob: Blob
  text: string
  model: string
  voiceId: string
  voiceName: string
  segmentIndex?: number
  segmentTotal?: number
}

export async function saveVoiceGeneration(
  input: SaveVoiceGenerationInput
): Promise<VoiceGenerationRecord | null> {
  const form = new FormData()
  form.append('audio', input.blob, 'speech.mp3')
  form.append('text', input.text)
  form.append('model', input.model)
  form.append('voice_id', input.voiceId)
  form.append('voice_name', input.voiceName)
  if (input.segmentIndex) {
    form.append('segment_index', String(input.segmentIndex))
  }
  if (input.segmentTotal) {
    form.append('segment_total', String(input.segmentTotal))
  }
  const res = await api.post(API_ENDPOINTS.USER_VOICE_GENERATIONS, form, {
    skipBusinessError: true,
    skipErrorHandler: true,
    timeout: 180_000,
  })
  requireServerSuccess(res.data)
  const item = res.data?.data
  if (!item || typeof item !== 'object' || typeof item.id !== 'string') {
    return null
  }
  return {
    id: item.id,
    text: typeof item.text === 'string' ? item.text : input.text,
    model: typeof item.model === 'string' ? item.model : input.model,
    voice_id: typeof item.voice_id === 'string' ? item.voice_id : input.voiceId,
    voice_name:
      typeof item.voice_name === 'string' ? item.voice_name : input.voiceName,
    segment_index: Number(item.segment_index) || 0,
    segment_total: Number(item.segment_total) || 0,
    share_token:
      typeof item.share_token === 'string' ? item.share_token : undefined,
    size_bytes: Number(item.size_bytes) || input.blob.size,
    created_at: Number(item.created_at) || Math.floor(Date.now() / 1000),
  }
}

export async function getVoiceGenerationAudio(id: string): Promise<Blob> {
  const res = await api.get(
    `${API_ENDPOINTS.USER_VOICE_GENERATIONS}/${encodeURIComponent(id)}/audio`,
    {
      responseType: 'blob',
      skipBusinessError: true,
      skipErrorHandler: true,
      disableDuplicate: true,
      timeout: 120_000,
    }
  )
  const blob = res.data as Blob
  // Error envelopes can arrive with a 200 status; never hand JSON to <audio>.
  if (blob.type.includes('json')) {
    throw new Error('Audio is unavailable')
  }
  return blob
}

export async function deleteVoiceGeneration(id: string): Promise<void> {
  const res = await api.delete(
    `${API_ENDPOINTS.USER_VOICE_GENERATIONS}/${encodeURIComponent(id)}`,
    { skipBusinessError: true, skipErrorHandler: true }
  )
  requireServerSuccess(res.data)
}

export async function shareVoiceGeneration(id: string): Promise<string> {
  const res = await api.post(
    `${API_ENDPOINTS.USER_VOICE_GENERATIONS}/${encodeURIComponent(id)}/share`,
    undefined,
    { skipBusinessError: true, skipErrorHandler: true }
  )
  requireServerSuccess(res.data)
  const token = res.data?.data?.share_token
  if (typeof token !== 'string' || !token) {
    throw new Error('Share link was not created')
  }
  return token
}

export async function unshareVoiceGeneration(id: string): Promise<void> {
  const res = await api.delete(
    `${API_ENDPOINTS.USER_VOICE_GENERATIONS}/${encodeURIComponent(id)}/share`,
    { skipBusinessError: true, skipErrorHandler: true }
  )
  requireServerSuccess(res.data)
}

export function voiceShareAudioUrl(token: string): string {
  const path = `${API_ENDPOINTS.VOICE_SHARE}/${encodeURIComponent(token)}/audio`
  if (typeof window === 'undefined') return path
  return new URL(path, window.location.origin).toString()
}
