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
  VoicePackage,
  VoicePackageKeyCreated,
  VoicePackageKeys,
  VoiceTeam,
  VoiceTeamInvite,
} from './types'

const BASE = '/api/user/voice-package'

export const VOICE_PACKAGE_QUERY_KEY = ['voice-package'] as const
export const VOICE_PACKAGE_KEYS_QUERY_KEY = ['voice-package', 'keys'] as const

export async function getVoicePackage(): Promise<VoicePackage> {
  const res = await api.get(BASE)
  const data = requireServerSuccess(res.data)?.data as
    | Partial<VoicePackage>
    | undefined
  return {
    wallet_quota: data?.wallet_quota,
    on_sale: Boolean(data?.on_sale),
    clone_slots: data?.clone_slots ?? 0,
    chars: data?.chars ?? 0,
    max_ops: data?.max_ops ?? 0,
    form_hours: data?.form_hours ?? 0,
    max_size: data?.max_size ?? 3,
    plan: data?.plan,
    options: Array.isArray(data?.options) ? data.options : [],
    teams: Array.isArray(data?.teams) ? data.teams : [],
  }
}

export async function createVoiceTeam(
  size: number,
  expectedShareQuota?: number,
  expectedQuoteVersion?: string
): Promise<VoiceTeam> {
  const res = await api.post(`${BASE}/teams`, {
    size,
    expected_share_quota: expectedShareQuota,
    expected_quote_version: expectedQuoteVersion,
  })
  return requireServerSuccess(res.data)?.data as VoiceTeam
}

export async function getVoiceTeamInvite(
  code: string
): Promise<VoiceTeamInvite> {
  const res = await api.get(`${BASE}/join/${encodeURIComponent(code)}`)
  const data = requireServerSuccess(res.data)?.data as VoiceTeamInvite
  return { ...data, members: Array.isArray(data?.members) ? data.members : [] }
}

export async function joinVoiceTeam(code: string): Promise<VoiceTeam> {
  const res = await api.post(`${BASE}/join/${encodeURIComponent(code)}`)
  return requireServerSuccess(res.data)?.data as VoiceTeam
}

export async function upgradeVoiceTeam(teamId: number): Promise<VoiceTeam> {
  const res = await api.post(`${BASE}/teams/${teamId}/solo`)
  return requireServerSuccess(res.data)?.data as VoiceTeam
}

export async function cancelVoiceTeam(teamId: number): Promise<VoiceTeam> {
  const res = await api.post(`${BASE}/teams/${teamId}/cancel`)
  return requireServerSuccess(res.data)?.data as VoiceTeam
}

export async function renewVoiceTeam(
  teamId: number,
  expectedShareQuota: number,
  expectedQuoteVersion?: string
): Promise<VoiceTeam> {
  const res = await api.post(`${BASE}/teams/${teamId}/renew`, {
    expected_share_quota: expectedShareQuota,
    expected_quote_version: expectedQuoteVersion,
  })
  return requireServerSuccess(res.data)?.data as VoiceTeam
}

export async function inviteVoiceTeamMember(
  teamId: number,
  email: string
): Promise<VoiceTeam> {
  const res = await api.post(`${BASE}/teams/${teamId}/invite`, { email })
  return requireServerSuccess(res.data)?.data as VoiceTeam
}

export async function getVoicePackageKeys(): Promise<VoicePackageKeys> {
  const res = await api.get(`${BASE}/keys`)
  const data = requireServerSuccess(res.data)?.data as VoicePackageKeys
  return {
    ...data,
    keys: Array.isArray(data?.keys) ? data.keys : [],
  }
}

export async function createVoicePackageKey(
  name: string
): Promise<VoicePackageKeyCreated> {
  const res = await api.post(`${BASE}/keys`, { name })
  return requireServerSuccess(res.data)?.data as VoicePackageKeyCreated
}

export async function revokeVoicePackageKey(keyId: number): Promise<void> {
  const res = await api.delete(`${BASE}/keys/${keyId}`)
  requireServerSuccess(res.data)
}

/** The page a friend opens to see the team and pay their share. */
export function voiceTeamInviteUrl(code: string): string {
  return `${window.location.origin}/voice-studio/package/join/${encodeURIComponent(code)}`
}
