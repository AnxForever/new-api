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

import { getUserGroups } from '@/features/playground/api'
import { PlaygroundVoice } from '@/features/playground/components/voice/playground-voice'
import { usePlaygroundVoice } from '@/features/playground/hooks/use-playground-voice'
import { useSpeechGroups } from '@/features/playground/hooks/use-speech-groups'
import { preferredSpeechGroup } from '@/features/playground/lib/voice/voice-model-options'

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
  const { groups: speechGroups, isLoading: isProbingSpeechGroups } =
    useSpeechGroups(groups)
  const [group, setGroup] = useState('')

  // Open on the first group that actually serves speech models. The
  // groups[0] fallback must wait for the probe: committing it while the probe
  // is still running pins the studio to a chat group (e.g. "Claude") that the
  // effect then never replaces once the speech group arrives.
  const isResolvingGroup = isLoading || isProbingSpeechGroups
  const defaultGroup =
    preferredSpeechGroup(speechGroups) ??
    (isResolvingGroup ? '' : (groups[0]?.value ?? ''))

  useEffect(() => {
    if (group || !defaultGroup) return
    setGroup(defaultGroup)
  }, [group, defaultGroup])

  const voice = usePlaygroundVoice({ group, messages: [] })

  if (isResolvingGroup || !group) {
    return (
      <div className='text-muted-foreground flex flex-1 items-center justify-center gap-2 py-20 text-sm'>
        {isLoading || isProbingSpeechGroups ? (
          <Loader2 className='size-4 animate-spin' />
        ) : null}
        {t('Loading...')}
      </div>
    )
  }

  return (
    <div className='berry-voice-studio flex min-h-0 flex-1 flex-col'>
      <VoiceStudioGuide />
      <PlaygroundVoice
        voice={voice}
        groups={speechGroups}
        group={group}
        onGroupChange={setGroup}
      />
    </div>
  )
}
