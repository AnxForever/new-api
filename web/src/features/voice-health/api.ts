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

import type { VoiceAccountCredit, VoiceAccountReport } from './types'

const ENDPOINT = '/api/user/voice-tools/account'

function normalizeCredit(raw: Partial<VoiceAccountCredit>): VoiceAccountCredit {
  return {
    key_id: raw.key_id ?? '',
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
