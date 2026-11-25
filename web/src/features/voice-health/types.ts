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
 * Reachability of the official provider as a whole. It is probed with key
 * failover, so `ok` says the provider answers, not that every key is usable.
 */
export interface VoiceAccountHealth {
  ok: boolean
  detail: string
}

export interface VoiceAccountPool {
  total: number
  available: number
  resting: number
}

/**
 * One official key's monthly character allowance. `used`, `limit` and
 * `remaining` stay null while the key rests or when reading it failed, and a
 * healthy account can still report a limit of 0.
 */
export interface VoiceAccountCredit {
  key_id: string
  available: boolean
  resting: boolean
  error: string
  used: number | null
  limit: number | null
  remaining: number | null
  reset_unix: number
}

export interface VoiceAccountReport {
  checked_at: number
  health: VoiceAccountHealth
  pool: VoiceAccountPool
  reserve: number
  accounts: VoiceAccountCredit[]
}
