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
import { t } from 'i18next'

import { api } from '@/lib/api'
import {
  createServerError,
  requireServerSuccess,
} from '@/lib/server-error-message'

import {
  type BYOKDialogueTurn,
  type BYOKSpeechInput,
  type BYOKVoice,
  readAudioError,
} from './api'

function relayHeaders(key: string): Record<string, string> {
  return { 'xi-api-key': key }
}

export async function listRelayVoices(key: string): Promise<BYOKVoice[]> {
  try {
    const res = await api.get('/v1/voices', {
      headers: relayHeaders(key),
      skipBusinessError: true,
      skipErrorHandler: true,
      disableDuplicate: true,
    })
    const body = requireServerSuccess(res.data) as
      | { voices?: BYOKVoice[] }
      | undefined
    return Array.isArray(body?.voices) ? body.voices : []
  } catch (error) {
    throw createServerError(error, t('Please try again later.'))
  }
}

export async function synthesizeRelay(
  key: string,
  input: BYOKSpeechInput,
  signal?: AbortSignal
): Promise<Blob> {
  try {
    const res = await api.post(
      `/v1/text-to-speech/${encodeURIComponent(input.voiceId)}`,
      {
        text: input.text,
        model_id: input.modelId,
        voice_settings: input.voiceSettings,
      },
      {
        headers: relayHeaders(key),
        params: { output_format: 'mp3_44100_128' },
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
  } catch (error) {
    throw createServerError(error, t('Please try again later.'))
  }
}

export async function synthesizeRelayDialogue(
  key: string,
  params: { turns: BYOKDialogueTurn[]; modelId?: string },
  signal?: AbortSignal
): Promise<Blob> {
  try {
    const res = await api.post(
      '/v1/text-to-dialogue',
      {
        inputs: params.turns.map((turn) => ({
          text: turn.text,
          voice_id: turn.voiceId,
        })),
        model_id: params.modelId ?? 'eleven_v3',
      },
      {
        headers: relayHeaders(key),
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
  } catch (error) {
    throw createServerError(error, t('Please try again later.'))
  }
}
