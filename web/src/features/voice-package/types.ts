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
export type VoiceTeamStatus =
  | 'forming'
  | 'provisioning'
  | 'queued'
  | 'active'
  | 'expired'
  | 'refunded'

export type VoicePackagePeriod = {
  duration_unit?: string
  duration_value?: number
  custom_seconds?: number
}

export type VoicePackageQuote = VoicePackagePeriod & {
  quote_version?: string
  share_money: number
  share_quota: number
  clone_slots: number
  chars: number
  max_ops?: number
  currency?: string
}

export type VoiceTeamMember = {
  name: string
  is_leader: boolean
  is_self: boolean
  joined_at: number
}

/** One way to buy the package: alone, or one share of a team of 2 or 3. */
export type VoicePackageOption = {
  quote_version?: string
  size: number
  share_money: number
  share_quota: number
  clone_slots: number
  chars: number
  max_ops?: number
}

export type VoiceTeamInviteState = {
  email: string
  status: '' | 'waiting' | 'sent' | 'joined' | 'failed' | 'revoked'
  sent_at: number
  error?: string
}

export type VoiceTeam = VoicePackagePeriod & {
  id: number
  size: number
  status: VoiceTeamStatus
  is_leader: boolean
  invite_code?: string
  members: VoiceTeamMember[]
  invite?: VoiceTeamInviteState
  share_money: number
  share_quota: number
  clone_slots: number
  chars: number
  dedicated: boolean
  refunded: boolean
  form_deadline: number
  start_time: number
  end_time: number
  created_at: number
  currency?: string
  max_ops?: number
  upgrade_quota?: number
  can_upgrade?: boolean
  can_cancel?: boolean
  can_renew?: boolean
  can_join?: boolean
  can_join_reason?: string
  previous_team_id?: number
  next_start_time?: number
  renewal_quote?: VoicePackageQuote
}

export type VoicePackageKey = {
  id: number
  name: string
  key_prefix: string
  created_at: number
  last_used_at: number
}

export type VoicePackageKeys = {
  keys: VoicePackageKey[]
  base_url: string
  speech_url: string
  chars_limit: number
  chars_used: number
  period_end: number
}

export type VoicePackageKeyCreated = VoicePackageKeys & {
  key: string
}

export type VoicePackage = {
  wallet_quota?: number
  on_sale: boolean
  clone_slots: number
  chars: number
  max_ops: number
  form_hours: number
  max_size: number
  plan?: {
    title: string
    price_amount: number
    currency: string
    duration_unit: string
    duration_value: number
    custom_seconds: number
  }
  options: VoicePackageOption[]
  teams: VoiceTeam[]
}

export type VoiceTeamInvite = VoicePackagePeriod & {
  size: number
  status: VoiceTeamStatus
  members: VoiceTeamMember[]
  joined: boolean
  share_money: number
  share_quota: number
  clone_slots: number
  chars: number
  form_deadline: number
  max_ops?: number
  currency?: string
  wallet_quota?: number
  can_join?: boolean
  can_join_reason?: string
  previous_team_id?: number
  next_start_time?: number
}
