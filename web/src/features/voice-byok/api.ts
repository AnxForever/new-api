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

const BASE = '/api/user/byok'

function keyHeaders(key: string): Record<string, string> {
  return { 'X-ElevenLabs-Key': key }
}

export interface BYOKAccount {
  character_count: number
  character_limit: number
  tier: string
}

export interface BYOKVoice {
  voice_id: string
  name: string
  category?: string
  labels?: Record<string, unknown>
  preview_url?: string
}

export async function getBYOKAccount(key: string): Promise<BYOKAccount> {
  const res = await api.get(`${BASE}/account`, {
    headers: keyHeaders(key),
    skipBusinessError: true,
    skipErrorHandler: true,
    disableDuplicate: true,
  })
  const body = requireServerSuccess(res.data)
  return (body?.data ?? body) as BYOKAccount
}

export async function listBYOKVoices(key: string): Promise<BYOKVoice[]> {
  const res = await api.get(`${BASE}/voices`, {
    headers: keyHeaders(key),
    skipBusinessError: true,
    skipErrorHandler: true,
    disableDuplicate: true,
  })
  const body = requireServerSuccess(res.data)
  const data = (body?.data ?? body) as { voices?: BYOKVoice[] } | undefined
  return Array.isArray(data?.voices) ? data.voices : []
}

export interface BYOKSpeechInput {
  voiceId: string
  text: string
  modelId: string
  voiceSettings?: {
    stability?: number
    similarity_boost?: number
    style?: number
    speed?: number
    use_speaker_boost?: boolean
  }
}

/**
 * The upstream error arrives as a JSON body because the request asks for audio.
 * Pull the sentence the server already translated for the user.
 */
export async function readAudioError(blob: Blob): Promise<Error> {
  try {
    const parsed = JSON.parse(await blob.text()) as { message?: string }
    return new Error(parsed.message || '语音生成失败，请稍后再试')
  } catch {
    return new Error('语音生成失败，请稍后再试')
  }
}

export async function synthesizeBYOK(
  key: string,
  input: BYOKSpeechInput,
  signal?: AbortSignal
): Promise<Blob> {
  const res = await api.post(
    `${BASE}/speech/${encodeURIComponent(input.voiceId)}`,
    {
      text: input.text,
      model_id: input.modelId,
      voice_settings: input.voiceSettings,
    },
    {
      headers: keyHeaders(key),
      responseType: 'blob',
      skipBusinessError: true,
      skipErrorHandler: true,
      disableDuplicate: true,
      signal,
      timeout: 180_000,
    }
  )
  const blob = res.data as Blob
  if (blob.type.includes('json')) {
    throw await readAudioError(blob)
  }
  return blob
}

export interface BYOKDialogueTurn {
  text: string
  voiceId: string
}

export async function synthesizeBYOKDialogue(
  key: string,
  params: { turns: BYOKDialogueTurn[]; modelId?: string },
  signal?: AbortSignal
): Promise<Blob> {
  const res = await api.post(
    `${BASE}/dialogue`,
    {
      inputs: params.turns.map((turn) => ({
        text: turn.text,
        voice_id: turn.voiceId,
      })),
      model_id: params.modelId ?? 'eleven_v3',
    },
    {
      headers: keyHeaders(key),
      responseType: 'blob',
      skipBusinessError: true,
      skipErrorHandler: true,
      disableDuplicate: true,
      signal,
      timeout: 180_000,
    }
  )
  const blob = res.data as Blob
  if (blob.type.includes('json')) {
    throw await readAudioError(blob)
  }
  return blob
}
