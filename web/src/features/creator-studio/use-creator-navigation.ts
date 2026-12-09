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

import {
  useOfficialVoiceCapabilities,
  type OfficialVoiceFeature,
} from '@/features/playground/hooks/use-official-voice-capabilities'
import { OFFICIAL_VOICE_GROUP } from '@/features/playground/lib/voice/voice-model-options'
import { getUserVoiceCapabilities } from '@/features/voice-tools/api'
import { useStatus } from '@/hooks/use-status'
import { isSidebarModuleEnabledFromStatus } from '@/lib/nav-modules'
import { useAuthStore } from '@/stores/auth-store'

import { creatorHome, type CreatorDestination } from './catalog'

export function isCreatorDestinationEnabled(
  destination: CreatorDestination,
  status: Record<string, unknown> | null
): boolean {
  if (destination === creatorHome) return true
  if ('path' in destination && destination.path === '/music-studio') {
    return isSidebarModuleEnabledFromStatus(status, 'chat', 'music', false)
  }
  if ('sidebarModule' in destination) {
    return isSidebarModuleEnabledFromStatus(
      status,
      destination.sidebarModule.section,
      destination.sidebarModule.module
    )
  }
  return isSidebarModuleEnabledFromStatus(status, 'chat', 'voice')
}

const RESTRICTED_FEATURES: Partial<
  Record<CreatorDestination['title'], OfficialVoiceFeature>
> = {
  'Voice Design': 'voice_design',
  Music: 'music',
  'Music Studio': 'music',
  'Sound effects': 'sound_generation',
  'Audio isolation': 'audio_isolation',
  'Voice changer': 'voice_changer',
}

export function useCreatorDestinationEnabled() {
  const { status } = useStatus()
  const record = status as Record<string, unknown> | null
  const signedIn = useAuthStore((state) => Boolean(state.auth.user))
  const capabilities = useQuery({
    queryKey: ['creator-official-voice-models'],
    queryFn: getUserVoiceCapabilities,
    enabled: signedIn,
    staleTime: 5 * 60_000,
  })
  const model =
    capabilities.data?.models.find(
      (item) => item.provider === 'fish' && item.purpose === 'tts'
    )?.id ??
    capabilities.data?.models.find((item) => item.purpose === 'tts')?.id ??
    ''
  const official = useOfficialVoiceCapabilities(model, OFFICIAL_VOICE_GROUP)

  return (destination: CreatorDestination) => {
    if (!isCreatorDestinationEnabled(destination, record)) return false
    const feature = RESTRICTED_FEATURES[destination.title]
    return !feature || official.supports(feature)
  }
}
