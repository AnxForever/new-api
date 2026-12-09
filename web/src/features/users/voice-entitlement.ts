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

export interface VoiceEntitlement {
  enabled: boolean
  quota_limit: number
  quota_remaining: number
  quota_used: number
  clone_slot_limit: number
  clone_slots_used: number
  expires_at: number
  token_id: number
  token_key?: string
}

const base = (userId: number) => `/api/user/${userId}/voice-entitlement`

export async function getVoiceEntitlement(
  userId: number
): Promise<VoiceEntitlement | null> {
  const res = await api.get(base(userId))
  const body = requireServerSuccess(res.data)
  return (body?.data ?? null) as VoiceEntitlement | null
}

export async function upsertVoiceEntitlement(
  userId: number,
  payload: {
    quota_limit: number
    clone_slot_limit: number
    expires_at: number
  }
): Promise<VoiceEntitlement> {
  const res = await api.post(base(userId), payload)
  const body = requireServerSuccess(res.data)
  return body?.data as VoiceEntitlement
}

export async function deleteVoiceEntitlement(userId: number): Promise<void> {
  const res = await api.delete(base(userId))
  requireServerSuccess(res.data)
}
