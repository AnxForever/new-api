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
  /** Fish reports a shared pool account instead of an ElevenLabs key. */
  account_id?: string
  label?: string
  state?: string
  clones?: number
  available: boolean
  resting: boolean
  error: string
  used: number | null
  limit: number | null
  remaining: number | null
  reset_unix: number
}

export interface VoiceAccountReport {
  provider?: string
  clone_count?: number
  official_error?: string
  checked_at: number
  health: VoiceAccountHealth
  pool: VoiceAccountPool
  reserve: number
  accounts: VoiceAccountCredit[]
}

/** One pooled account and the credits it has left, for the mirror list. */
export interface VoiceMirrorAccount {
  key_id: string
  remaining: number | null
}

/**
 * A voice that only one account can speak. A copy carries its own upstream id
 * and is hidden from callers: the site voice id keeps routing to both.
 */
export interface VoiceMirrorVoice {
  voice_id: string
  name: string
  category: string
  holder: string
  mirrorable: boolean
  mirrored: string[]
}

export interface VoiceMirrorReport {
  accounts: VoiceMirrorAccount[]
  voices: VoiceMirrorVoice[]
  /** Why the official voice listing could not be read; empty when it was. */
  official_error?: string
}

export interface VoiceMirrorResult {
  voice_id: string
  mirrored: boolean
  reason?: string
  mirror_voice_id?: string
  key_id?: string
}

export interface VoiceMirrorRemoval {
  voice_id: string
  removed: string[]
}
