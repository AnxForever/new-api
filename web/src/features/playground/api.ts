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
import { api } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'

import { API_ENDPOINTS } from './constants'
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ModelOption,
  GroupOption,
  VoiceCatalog,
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
    source: 'default' | 'shared'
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
  form: FormData
): Promise<{ id: string }> {
  const res = await api.post(API_ENDPOINTS.USER_VOICE_CLONE, form, {
    params: { model, group },
    timeout: 120_000,
  })
  return res.data?.data as { id: string }
}

export async function deleteUserVoice(
  model: string,
  group: string,
  voiceId: string
): Promise<void> {
  await api.delete(
    `${API_ENDPOINTS.USER_VOICES}/${encodeURIComponent(voiceId)}`,
    {
      params: { model, group },
    }
  )
}

/**
 * Generate speech through the dashboard session. Returns the audio blob.
 *
 * `voice_settings` is not part of the OpenAI audio spec, but New API forwards
 * it verbatim and the speech adapter translates the ElevenLabs knobs for the
 * upstream provider (cloned MiniMax voices honour speed, pitch and volume).
 */
export async function synthesizeSpeech(
  model: string,
  input: string,
  voice: string,
  settings?: Partial<VoiceSettings>,
  signal?: AbortSignal
): Promise<Blob> {
  const payload: Record<string, unknown> = {
    model,
    input,
    voice,
    response_format: 'mp3',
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
    payload.voice_settings = voiceSettings
  }
  const res = await api.post(API_ENDPOINTS.SPEECH, payload, {
    responseType: 'blob',
    skipErrorHandler: true,
    signal,
    timeout: 180_000,
  })
  return res.data as Blob
}

/**
 * Upstream errors arrive as a JSON error blob because the request asks for
 * binary audio. Pull a readable message out of it.
 */
export async function describeSpeechError(error: unknown): Promise<string> {
  const response = (error as { response?: { data?: unknown; status?: number } })
    ?.response
  const data = response?.data

  if (data instanceof Blob) {
    try {
      const text = await data.text()
      try {
        const parsed = JSON.parse(text) as {
          error?: { message?: string }
          message?: string
        }
        return (
          parsed.error?.message || parsed.message || text || 'Request failed'
        )
      } catch {
        return text || 'Request failed'
      }
    } catch {
      return 'Request failed'
    }
  }

  if (typeof data === 'string' && data) return data
  if (data && typeof data === 'object') {
    const parsed = data as { error?: { message?: string }; message?: string }
    return parsed.error?.message || parsed.message || 'Request failed'
  }
  if (response?.status) return `Request failed (HTTP ${response.status})`
  return (error as Error)?.message || 'Request failed'
}

/**
 * Get user groups
 */
export async function getUserGroups(): Promise<GroupOption[]> {
  const res = await api.get(API_ENDPOINTS.USER_GROUPS)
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
