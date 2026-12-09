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

import type {
  VoiceAccountCredit,
  VoiceAccountReport,
  VoiceMirrorReport,
  VoiceMirrorRemoval,
  VoiceMirrorResult,
} from './types'

const ENDPOINT = '/api/user/voice-tools/account'
const MIRRORS_ENDPOINT = '/api/user/voice-tools/official-voices/mirrors'

function normalizeCredit(raw: Partial<VoiceAccountCredit>): VoiceAccountCredit {
  return {
    key_id: raw.key_id ?? raw.account_id ?? '',
    account_id: raw.account_id,
    label: raw.label,
    state: raw.state,
    clones: raw.clones,
    available: raw.available === true,
    resting: raw.resting === true,
    error: raw.error ?? '',
    used: typeof raw.used === 'number' ? raw.used : null,
    limit: typeof raw.limit === 'number' ? raw.limit : null,
    remaining: typeof raw.remaining === 'number' ? raw.remaining : null,
    reset_unix: typeof raw.reset_unix === 'number' ? raw.reset_unix : 0,
  }
}

export async function getVoiceAccountHealth(): Promise<VoiceAccountReport> {
  const res = await api.get(ENDPOINT)
  const body = requireServerSuccess(res.data)
  const data = (body?.data ?? body) as Partial<VoiceAccountReport> | undefined
  return {
    ...(data?.provider ? { provider: data.provider } : {}),
    ...(typeof data?.clone_count === 'number'
      ? { clone_count: data.clone_count }
      : {}),
    ...(typeof data?.official_error === 'string'
      ? { official_error: data.official_error }
      : {}),
    checked_at: data?.checked_at ?? 0,
    health: {
      ok: data?.health?.ok === true,
      detail: data?.health?.detail ?? '',
    },
    pool: {
      total: data?.pool?.total ?? 0,
      available: data?.pool?.available ?? 0,
      resting: data?.pool?.resting ?? 0,
    },
    reserve: data?.reserve ?? 0,
    accounts: Array.isArray(data?.accounts)
      ? data.accounts.map(normalizeCredit)
      : [],
  }
}

/**
 * Voices only one account can speak, next to what each account has left. The
 * adapter derives the list from its merged voice listing, so this is free.
 */
export async function getVoiceMirrorReport(): Promise<VoiceMirrorReport> {
  const res = await api.get(MIRRORS_ENDPOINT)
  const body = requireServerSuccess(res.data)
  const data = (body?.data ?? body) as Partial<VoiceMirrorReport> | undefined
  return {
    accounts: Array.isArray(data?.accounts)
      ? data.accounts.map((raw) => ({
          key_id: raw.key_id ?? '',
          remaining: typeof raw.remaining === 'number' ? raw.remaining : null,
        }))
      : [],
    voices: Array.isArray(data?.voices)
      ? data.voices.map((raw) => ({
          voice_id: raw.voice_id ?? '',
          name: raw.name ?? '',
          category: raw.category ?? '',
          holder: raw.holder ?? '',
          mirrorable: raw.mirrorable === true,
          mirrored: Array.isArray(raw.mirrored) ? raw.mirrored : [],
        }))
      : [],
    official_error:
      typeof data?.official_error === 'string' ? data.official_error : '',
  }
}

/** Copy an exclusive voice onto the other account; spends a voice slot. */
export async function createVoiceMirror(
  voiceId: string
): Promise<VoiceMirrorResult> {
  const res = await api.post(MIRRORS_ENDPOINT, { voice_id: voiceId })
  const body = requireServerSuccess(res.data)
  const data = (body?.data ?? body) as Partial<VoiceMirrorResult> | undefined
  return {
    voice_id: data?.voice_id ?? voiceId,
    mirrored: data?.mirrored === true,
    reason: typeof data?.reason === 'string' ? data.reason : undefined,
    mirror_voice_id:
      typeof data?.mirror_voice_id === 'string'
        ? data.mirror_voice_id
        : undefined,
    key_id: typeof data?.key_id === 'string' ? data.key_id : undefined,
  }
}

/** Delete every copy of a voice, keeping the original where it always was. */
export async function removeVoiceMirror(
  voiceId: string
): Promise<VoiceMirrorRemoval> {
  const res = await api.delete(
    `${MIRRORS_ENDPOINT}/${encodeURIComponent(voiceId)}`
  )
  const body = requireServerSuccess(res.data)
  const data = (body?.data ?? body) as Partial<VoiceMirrorRemoval> | undefined
  return {
    voice_id: data?.voice_id ?? voiceId,
    removed: Array.isArray(data?.removed) ? data.removed.map(String) : [],
  }
}
