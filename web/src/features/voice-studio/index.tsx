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
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { getUserGroups } from '@/features/playground/api'
import { PlaygroundVoice } from '@/features/playground/components/voice/playground-voice'
import { usePlaygroundVoice } from '@/features/playground/hooks/use-playground-voice'
import { useSpeechGroups } from '@/features/playground/hooks/use-speech-groups'
import { preferredSpeechGroup } from '@/features/playground/lib/voice/voice-model-options'
import type { GroupOption, ModelOption } from '@/features/playground/types'

import { VoiceStudioGuide } from './guide'

const STUDIO_CACHE_KEY = 'newapi:voice-studio:groups:v1'

interface StudioCache {
  groups: GroupOption[]
  modelsByGroup: Record<string, ModelOption[]>
  group: string
}

/**
 * Finding the speech groups costs one request per group the account belongs
 * to, and the studio cannot paint until they answer. Remembering the last
 * answer lets a phone show the studio immediately and refresh underneath.
 * The cache is only ever a starting point: a live probe replaces it, and the
 * group is re-checked against the live list.
 */
function readStudioCache(): StudioCache | null {
  try {
    const raw = window.localStorage.getItem(STUDIO_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StudioCache> | null
    if (
      !parsed ||
      !Array.isArray(parsed.groups) ||
      parsed.groups.length === 0
    ) {
      return null
    }
    return {
      groups: parsed.groups,
      modelsByGroup:
        parsed.modelsByGroup && typeof parsed.modelsByGroup === 'object'
          ? parsed.modelsByGroup
          : {},
      group: typeof parsed.group === 'string' ? parsed.group : '',
    }
  } catch {
    return null
  }
}

function writeStudioCache(cache: StudioCache): void {
  try {
    window.localStorage.setItem(STUDIO_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // Private mode or a full quota only costs the next visit some time.
  }
}

/**
 * Standalone voice studio. It reuses the playground's voice hook and panel so
 * the voice configured here is exactly the one the playground reads replies
 * with; the playground itself stays chat-only.
 */
export function VoiceStudio() {
  const { t } = useTranslation()
  const cached = useMemo(readStudioCache, [])
  const { data: groups = [], isLoading } = useQuery({
    queryKey: ['playground-groups'],
    queryFn: getUserGroups,
  })
  const {
    groups: probedGroups,
    modelsByGroup: probedModels,
    isLoading: isProbingSpeechGroups,
  } = useSpeechGroups(groups)

  // Prefer what the probe just returned; fall back to the last visit so the
  // panel can render before the per-group requests finish. Memoised because
  // an effect below compares this list on every render.
  const hasProbe = probedGroups.length > 0
  const speechGroups = useMemo(
    () => (probedGroups.length > 0 ? probedGroups : (cached?.groups ?? [])),
    [probedGroups, cached]
  )
  const modelsByGroup = hasProbe ? probedModels : (cached?.modelsByGroup ?? {})
  const [group, setGroup] = useState(() => cached?.group ?? '')

  // Open on the first group that actually serves speech models. The
  // groups[0] fallback must wait for the probe: committing it while the probe
  // is still running pins the studio to a chat group (e.g. "Claude") that the
  // effect then never replaces once the speech group arrives.
  const isResolvingGroup = speechGroups.length === 0
  const defaultGroup =
    preferredSpeechGroup(speechGroups) ??
    (isLoading || isProbingSpeechGroups ? '' : (groups[0]?.value ?? ''))

  useEffect(() => {
    if (group || !defaultGroup) return
    setGroup(defaultGroup)
  }, [group, defaultGroup])

  // A remembered group can go away (removed from it, access revoked). Follow
  // the live list instead of leaving the studio on a group it cannot use.
  useEffect(() => {
    if (!group || speechGroups.length === 0) return
    if (speechGroups.some((item) => item.value === group)) return
    setGroup(preferredSpeechGroup(speechGroups) ?? speechGroups[0].value)
  }, [group, speechGroups])

  const activeGroup = group || defaultGroup
  const voice = usePlaygroundVoice({
    group: activeGroup,
    messages: [],
    modelsByGroup,
  })

  useEffect(() => {
    if (!activeGroup || !hasProbe) return
    writeStudioCache({
      groups: probedGroups,
      modelsByGroup: probedModels,
      group: activeGroup,
    })
  }, [activeGroup, hasProbe, probedGroups, probedModels])

  if (!activeGroup) {
    return (
      <div className='text-muted-foreground flex flex-1 items-center justify-center gap-2 py-20 text-sm'>
        {isLoading || isProbingSpeechGroups || isResolvingGroup ? (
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
        group={activeGroup}
        onGroupChange={setGroup}
      />
    </div>
  )
}
