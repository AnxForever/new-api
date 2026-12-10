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
export interface VoiceTaskResult {
  audio_url?: string
  srt_url?: string
  text?: string
  language_code?: string
  transcription_id?: string
}

export interface VoiceTask {
  /** TTS, dubbing and voice changer tasks use `id`; STT uses `task_id`. */
  id?: string
  task_id?: string
  status?: string
  progress?: number
  provider?: string
  text?: string
  voice_id?: string
  model_id?: string
  name?: string
  filename?: string
  source_lang?: string
  target_lang?: string
  audio_duration_secs?: number
  characters_used?: number
  credits_deducted?: number
  error?: string | null
  detail_error?: string | null
  result?: VoiceTaskResult
  metadata?: Record<string, unknown>
  created_at?: string
  updated_at?: string
}

export type VoiceTaskKind = 'tts' | 'stt' | 'dubbing' | 'changer'

export type UserVoiceJobKind =
  | 'tts'
  | 'dialogue'
  | 'stt'
  | 'changer'
  | 'dubbing'

export type UserVoiceJobStatus =
  | 'pending'
  | 'processing'
  | 'completed'
  | 'failed'
  | 'unknown'

export interface UserVoiceJob {
  id: string
  task_id?: string
  kind: UserVoiceJobKind
  model?: string
  status: UserVoiceJobStatus
  progress?: number
  created_at: string
  error?: string
  quota?: number
  result?: {
    text?: string
    text_truncated?: boolean
    file_name?: string
    source_language?: string
    target_language?: string
    audio_present?: boolean
    srt_present?: boolean
  }
}

export interface UserVoiceArtifact {
  key: string
  type: string
  mime_type?: string
  content_url: string
}

export interface VoiceModel {
  model_id: string
  name?: string
  description?: string
  can_do_text_to_speech?: boolean
  can_do_voice_conversion?: boolean
  maximum_text_length_per_request?: number
  token_cost_factor?: number
}

export interface DialogueSpeaker {
  provider: 'elevenlabs' | 'minimax' | 'capcut'
  voice_id: string
  model_id: string
  language_code: string
  voice_settings?: Record<string, number>
}

export function taskKey(task: VoiceTask): string {
  return task.id ?? task.task_id ?? ''
}

export function taskLabel(task: VoiceTask): string {
  const text = (task.text ?? '').trim()
  if (text) return text.length > 80 ? `${text.slice(0, 80)}…` : text
  if (task.filename) return task.filename
  if (task.name) return task.name
  return taskKey(task)
}

/** One voice from the community catalogue, as the adapter normalizes it. */
export interface SharedVoiceCandidate {
  public_owner_id: string
  voice_id: string
  name: string
  language: string
  gender: string
  accent: string
  age: string
  use_case: string
  description: string
  preview_url: string
  image_url: string
  languages: string[]
  added: boolean
}

/** One curated voice; `removed` entries stay listed so they can be re-added. */
export interface VoiceLibraryItem {
  id: number
  shared_voice_id: string
  voice_id: string
  name: string
  language: string
  gender: string
  accent: string
  status: 'active' | 'removed'
  preview_url: string
  created_at: number
  last_used_at: number
  removed_at: number
}

export interface VoiceLibraryQuotaAccount {
  key?: string
  used: number | null
  limit: number | null
  reserve: number
  edits_used?: number | null
  edits_limit?: number | null
  edits_reset_unix?: number
}

export interface VoiceLibraryQuota {
  accounts: VoiceLibraryQuotaAccount[]
  accounts_with_room: number
}

/** Site-wide view of the shared accounts' official clone capacity. */
export interface OfficialCloneOverview {
  totals: {
    all: number
    active: number
    stowed: number
    owners: number
  }
  limits: {
    per_user: number
    per_user_legacy: number
    legacy_cutoff: number
    ops_30d: number
    idle_seconds: number
  }
  users: {
    user_id: number
    username: string
    total: number
    active: number
    stowed: number
    last_active_at: number
    limit: number
  }[]
  near_stow: {
    voice_id: string
    voice_name: string
    user_id: number
    username: string
    last_active_at: number
    stow_at: number
  }[]
}

export interface VoiceLibraryPool {
  items: VoiceLibraryItem[]
  quota: VoiceLibraryQuota | null
  max_items: number
}

// ---- official account registry ------------------------------------------

export type OfficialAccountState =
  | 'spare'
  | 'active'
  | 'draining'
  | 'retired'
  | 'dead'

export const OFFICIAL_ACCOUNT_STATE_LABELS: Record<
  OfficialAccountState,
  string
> = {
  spare: 'Held for packages',
  active: 'Serving',
  draining: 'Moving voices off',
  retired: 'Retired',
  dead: 'Not working',
}

export interface OfficialAccountHealth {
  checked_unix?: number
  tier?: string
  status?: string
  voice_limit?: number
  character_limit?: number
  lapse_unix?: number
  strikes?: number
  error?: string
}

export interface OfficialAccount {
  key_id: string
  label: string
  state: OfficialAccountState
  effective?: string
  expires: number | null
  team: string
  note: string
  health?: OfficialAccountHealth | null
  voices: number
  exclusive: number
  rescue: string[]
  lost: string[]
  slots: { used: number; limit: number } | null
  remaining?: number | null
}

export interface OfficialAccountInput {
  label?: string
  note?: string
  expires?: string
  state?: OfficialAccountState
}

// ---- voice package teams ------------------------------------------------

export interface AdminVoiceTeam {
  team: {
    id: number
    plan_id: number
    size: number
    leader_id: number
    invite_code: string
    status: string
    share_quota: number
    key_id: string
    form_deadline: number
    start_time: number
    end_time: number
    settled_at: number
    previous_team_id: number
    root_team_id: number
    created_at: number
  }
  next_start_time?: number
  members: {
    id: number
    user_id: number
    paid_quota: number
    joined_at: number
    refunded_at: number
  }[]
}
