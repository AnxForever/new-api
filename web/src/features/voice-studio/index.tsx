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
import { Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { getUserGroups, getUserModels } from '@/features/playground/api'
import { PlaygroundVoice } from '@/features/playground/components/voice/playground-voice'
import { usePlaygroundVoice } from '@/features/playground/hooks/use-playground-voice'

import { VoiceStudioGuide } from './guide'

/**
 * Standalone voice studio. It reuses the playground's voice hook and panel so
 * the voice configured here is exactly the one the playground reads replies
 * with; the playground itself stays chat-only.
 */
export function VoiceStudio() {
  const { t } = useTranslation()
  const { data: groups = [], isLoading } = useQuery({
    queryKey: ['playground-groups'],
    queryFn: getUserGroups,
  })
  const [group, setGroup] = useState('')

  // Open on a group that actually serves speech models. Falling back to
  // groups[0] is wrong once a site splits groups by purpose: the first group is
  // often chat/image-only (e.g. "Claude"), and the studio would open on
  // "no speech model in this group" with the group picker hidden behind the
  // empty state, leaving the user stuck.
  const { data: defaultGroup = '' } = useQuery({
    queryKey: [
      'voice-studio-default-group',
      groups.map((item) => item.value).join(','),
    ],
    enabled: groups.length > 0 && group === '',
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      const results = await Promise.all(
        groups.map(async (item) => ({
          value: item.value,
          models: await getUserModels(item.value, 'audio').catch(() => []),
        }))
      )
      return (
        results.find((item) => item.models.length > 0)?.value ??
        groups.find((item) => item.value === 'default')?.value ??
        groups[0]?.value ??
        ''
      )
    },
  })

  useEffect(() => {
    if (group || !defaultGroup) return
    setGroup(defaultGroup)
  }, [group, defaultGroup])

  const voice = usePlaygroundVoice({ group, messages: [] })

  if (isLoading || !group) {
    return (
      <div className='text-muted-foreground flex flex-1 items-center justify-center gap-2 py-20 text-sm'>
        {isLoading ? <Loader2 className='size-4 animate-spin' /> : null}
        {t('Loading...')}
      </div>
    )
  }

  return (
    <>
      <VoiceStudioGuide />
      <PlaygroundVoice
        voice={voice}
        groups={groups}
        group={group}
        onGroupChange={setGroup}
      />
    </>
  )
}
