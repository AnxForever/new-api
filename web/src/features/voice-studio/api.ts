/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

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

const BASE = '/api/user/voice-profiles'

export interface VoiceTuningSettings {
  stability?: number
  similarity_boost?: number
  style?: number
  use_speaker_boost?: boolean
  speed?: number
  pitch?: number
  vol?: number
  clone_strength?: number
}

export interface VoiceTuningEffects {
  filter_preset_id?: string
  distance?: number
  environment_id?: string
  send_level?: number
  background_noise_id?: string
  pan?: number
}

export interface VoiceProfile {
  id: string
  name: string
  voice_id: string
  group: string
  model: string
  settings: VoiceTuningSettings
  effects: VoiceTuningEffects
  dictionary_ids: string[]
  tags: string
  is_default: boolean
  created_at: number
  updated_at: number
}

export interface VoiceProfileInput {
  name: string
  voice_id: string
  group: string
  model: string
  settings: VoiceTuningSettings
  effects: VoiceTuningEffects
  dictionary_ids: string[]
  tags: string
  is_default: boolean
}

export async function listVoiceProfiles(): Promise<VoiceProfile[]> {
  const res = await api.get(BASE)
  const body = requireServerSuccess(res.data)
  return Array.isArray(body.data) ? (body.data as VoiceProfile[]) : []
}

export async function createVoiceProfile(
  input: VoiceProfileInput
): Promise<VoiceProfile> {
  const res = await api.post(BASE, input)
  const body = requireServerSuccess(res.data)
  return body.data as VoiceProfile
}

export async function updateVoiceProfile(
  id: string,
  input: VoiceProfileInput
): Promise<VoiceProfile> {
  const res = await api.put(`${BASE}/${encodeURIComponent(id)}`, input)
  const body = requireServerSuccess(res.data)
  return body.data as VoiceProfile
}

export async function deleteVoiceProfile(id: string): Promise<void> {
  const res = await api.delete(`${BASE}/${encodeURIComponent(id)}`)
  requireServerSuccess(res.data)
}

const CHARACTERS_BASE = '/api/user/voice-characters'

export interface VoiceCharacter {
  id: string
  name: string
  voice_id: string
  group: string
  model: string
  settings: VoiceTuningSettings
  effects: VoiceTuningEffects
  dictionary_ids: string[]
  created_at: number
  updated_at: number
}

export type VoiceCharacterInput = Omit<
  VoiceCharacter,
  'id' | 'created_at' | 'updated_at'
>

export async function listVoiceCharacters(): Promise<VoiceCharacter[]> {
  const res = await api.get(CHARACTERS_BASE)
  const body = requireServerSuccess(res.data)
  return Array.isArray(body.data) ? (body.data as VoiceCharacter[]) : []
}

export async function saveVoiceCharacter(
  input: VoiceCharacterInput
): Promise<VoiceCharacter> {
  const res = await api.post(CHARACTERS_BASE, input)
  const body = requireServerSuccess(res.data)
  return body.data as VoiceCharacter
}

export async function deleteVoiceCharacter(id: string): Promise<void> {
  const res = await api.delete(`${CHARACTERS_BASE}/${encodeURIComponent(id)}`)
  requireServerSuccess(res.data)
}
