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

import { getUserModels } from '../api'
import type { GroupOption, ModelOption } from '../types'

interface SpeechGroupProbe {
  group: GroupOption
  models: ModelOption[]
}

export interface SpeechGroupsResult {
  groups: GroupOption[]
  /** The probe already fetched each group's audio models; hand them back so
   * the studio does not request the same list a second time. */
  modelsByGroup: Record<string, ModelOption[]>
  isLoading: boolean
}

/**
 * Groups that actually serve TTS models, in their original order. A site that
 * splits groups by purpose (chat / image / voice) should not offer the groups
 * without speech models in the voice pickers.
 */
export function useSpeechGroups(groups: GroupOption[]): SpeechGroupsResult {
  const { data, isLoading } = useQuery({
    queryKey: ['speech-groups', groups.map((item) => item.value).join(',')],
    enabled: groups.length > 0,
    staleTime: 10 * 60 * 1000,
    queryFn: async () => {
      const results = await Promise.all(
        groups.map(async (group): Promise<SpeechGroupProbe | null> => {
          try {
            return { group, models: await getUserModels(group.value, 'audio') }
          } catch {
            return null
          }
        })
      )
      const probed = results.filter(
        (item): item is SpeechGroupProbe => item !== null
      )
      // Every probe failing is a transport/auth problem, not "no speech
      // groups": throw so react-query retries instead of caching an empty list.
      if (probed.length === 0) throw new Error('speech groups unavailable')
      const serving = probed.filter((item) => item.models.length > 0)
      return {
        groups: serving.map((item) => item.group),
        modelsByGroup: Object.fromEntries(
          serving.map((item) => [item.group.value, item.models])
        ),
      }
    },
  })

  return {
    groups: data?.groups ?? [],
    modelsByGroup: data?.modelsByGroup ?? {},
    isLoading,
  }
}
