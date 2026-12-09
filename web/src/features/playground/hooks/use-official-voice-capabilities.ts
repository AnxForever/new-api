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
import { useQuery } from '@tanstack/react-query'

import { getUserVoices } from '@/features/playground/api'
import type {
  OfficialVoiceCapabilities,
  VoiceCatalog,
} from '@/features/playground/types'

export type OfficialVoiceFeature =
  | 'voice_design'
  | 'music'
  | 'sound_generation'
  | 'audio_isolation'
  | 'voice_changer'
  | 'realtime_stt'

type OfficialVoiceCatalog = {
  official_provider?: string
  official_capabilities?: Partial<OfficialVoiceCapabilities>
}

/**
 * Fish serves speech, but the ElevenLabs-only tools stay unavailable unless
 * the catalog explicitly advertises them. Older catalogs do not carry these
 * flags, so they retain the previous ElevenLabs behavior.
 */
export function officialVoiceFeatureSupported(
  catalog: OfficialVoiceCatalog | undefined,
  feature: OfficialVoiceFeature
): boolean {
  const capabilities = catalog?.official_capabilities
  if (capabilities?.[feature] !== undefined) return capabilities[feature]
  return catalog?.official_provider !== 'fish'
}

export function useOfficialVoiceCapabilities(
  model: string,
  group: string,
  catalog?: VoiceCatalog
) {
  const enabled = Boolean(model && group && !catalog)
  const query = useQuery({
    queryKey: ['official-voice-capabilities', model, group],
    queryFn: () => getUserVoices(model, group),
    enabled,
    staleTime: 60_000,
  })
  const current = catalog ?? query.data
  return {
    ...query,
    catalog: current,
    isFish: current?.official_provider === 'fish',
    loading: !catalog && query.isLoading,
    supports: (feature: OfficialVoiceFeature) =>
      officialVoiceFeatureSupported(current, feature),
  }
}
