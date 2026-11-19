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

import { useAuthStore } from '@/stores/auth-store'

import { getUserVoiceCapabilities } from './api'

export type VoiceJobAction = 'tts' | 'dialogue' | 'stt' | 'changer' | 'dubbing'

/**
 * Shared state for every voice form: the caller's session and group plus the
 * per-action availability the server advertises. The standalone studio and the
 * voice-tools page both need it.
 */
export function useUserVoiceContext() {
  const session = useAuthStore(
    (state) => state.auth.session?.sid ?? 'anonymous'
  )
  const group = useAuthStore((state) => state.auth.user?.group ?? 'default')
  const capabilities = useQuery({
    queryKey: ['user-vibi-voice-capabilities', session],
    queryFn: getUserVoiceCapabilities,
    staleTime: 60_000,
  })
  const actionReady = (kind: VoiceJobAction) =>
    capabilities.data?.actions.some(
      (action) =>
        action.kind === kind && action.available && Boolean(action.model)
    ) === true
  const actionReason = (kind: VoiceJobAction) =>
    capabilities.data?.actions.find((action) => action.kind === kind)?.reason
  const actionModel = (kind: VoiceJobAction) =>
    capabilities.data?.actions.find((action) => action.kind === kind)?.model
  return {
    session,
    group,
    capabilities,
    actionReady,
    actionReason,
    actionModel,
  }
}
