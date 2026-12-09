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
  getUserGroups,
  getUserModels,
  getUserVoices,
} from '@/features/playground/api'
import {
  getGroupFallback,
  getModelFallback,
} from '@/features/playground/lib/options/playground-option-utils'
import {
  getVoiceProviderForModel,
  preferredSpeechGroup,
  voiceProvidersMatch,
} from '@/features/playground/lib/voice/voice-model-options'
import type { GroupOption, ModelOption } from '@/features/playground/types'

import type { AgentDraft } from '../lib/draft'

const emptyGroups: GroupOption[] = []
const emptyModels: ModelOption[] = []
const discoveryOptions = {
  staleTime: 60_000,
  retry: false,
  meta: { errorToast: false },
} as const

export function useAgentOptions(
  draft: AgentDraft,
  userId?: number,
  ownGroup?: string
) {
  const groupQuery = useQuery({
    ...discoveryOptions,
    queryKey: ['voice-agent', userId, 'groups'],
    queryFn: getUserGroups,
  })
  const groups = groupQuery.data ?? emptyGroups
  const chatGroup = groups.length
    ? (getGroupFallback(groups, draft.chatGroup, ownGroup) ?? draft.chatGroup)
    : ''
  const speechGroup = groups.length
    ? (getGroupFallback(
        groups,
        draft.speechGroup,
        preferredSpeechGroup(groups)
      ) ?? draft.speechGroup)
    : ''

  const chatQuery = useQuery({
    ...discoveryOptions,
    queryKey: ['voice-agent', userId, 'chat-models', chatGroup],
    queryFn: () => getUserModels(chatGroup, 'chat'),
    enabled: Boolean(chatGroup),
  })
  const speechQuery = useQuery({
    ...discoveryOptions,
    queryKey: ['voice-agent', userId, 'speech-models', speechGroup],
    queryFn: () => getUserModels(speechGroup, 'audio'),
    enabled: Boolean(speechGroup),
  })
  const chatModels = chatQuery.data ?? emptyModels
  const speechModels = speechQuery.data ?? emptyModels
  const chatModel = chatModels.length
    ? (getModelFallback(chatModels, draft.chatModel) ?? draft.chatModel)
    : ''
  const speechModel = speechModels.length
    ? (getModelFallback(speechModels, draft.speechModel) ?? draft.speechModel)
    : ''

  const voiceQuery = useQuery({
    ...discoveryOptions,
    queryKey: ['voice-agent', userId, 'voices', speechGroup, speechModel],
    queryFn: () => getUserVoices(speechModel, speechGroup),
    enabled: Boolean(speechModel && speechGroup),
  })
  const speechProvider = getVoiceProviderForModel(speechModel)
  const voices = (voiceQuery.data?.voices ?? []).filter((voice) => {
    if (!voice.voice_id || voice.verification_required) return false
    if (['processing', 'failed', 'stowed'].includes(voice.status)) return false
    if (
      speechProvider &&
      voice.provider &&
      !voiceProvidersMatch(speechProvider, voice.provider)
    ) {
      return false
    }
    return true
  })
  const voice =
    voices.find((item) => item.voice_id === draft.voiceId) ??
    voices.find(
      (item) => item.voice_id === voiceQuery.data?.default_voice_id
    ) ??
    voices[0]

  return {
    groups,
    chatModels,
    speechModels,
    chatGroup,
    chatModel,
    speechGroup,
    speechModel,
    speechProvider,
    voices,
    voice,
    groupQuery,
    chatQuery,
    speechQuery,
    voiceQuery,
  }
}
