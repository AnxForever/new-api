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
import { useNavigate } from '@tanstack/react-router'
import { Loader2, Mic } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { getUserGroups } from '@/features/playground/api'
import { PlaygroundVoice } from '@/features/playground/components/voice/playground-voice'
import { usePlaygroundVoice } from '@/features/playground/hooks/use-playground-voice'
import { useSpeechGroups } from '@/features/playground/hooks/use-speech-groups'
import {
  OFFICIAL_VOICE_GROUP,
  preferredSpeechGroup,
} from '@/features/playground/lib/voice/voice-model-options'
import type { GroupOption, ModelOption } from '@/features/playground/types'
import {
  OfficialAudioIsolationPanel,
  OfficialSoundEffectPanel,
} from '@/features/voice-tools/official-tools'
import { useUserVoiceContext } from '@/features/voice-tools/use-user-voice-context'
import {
  ActionUnavailable,
  DialogueForm,
  LongTtsForm,
  MediaTaskForm,
  TranscriptionForm,
} from '@/features/voice-tools/user-voice-jobs'
import { WorkspaceGallery } from '@/features/voice-tools/workspace-gallery'

import { VoiceCharacterPanel } from './components/voice-character-panel'
import { VoiceProfilePanel } from './components/voice-profile-panel'
import { VoiceStudioGuide } from './guide'

const STUDIO_CACHE_KEY = 'newapi:voice-studio:groups:v1'

type StudioMode =
  | 'single'
  | 'works'
  | 'tts'
  | 'dialogue'
  | 'sfx'
  | 'stt'
  | 'changer'
  | 'dubbing'

const MODES: Array<{ value: StudioMode; label: string }> = [
  { value: 'single', label: 'Single line' },
  { value: 'works', label: 'My works' },
  { value: 'tts', label: 'Long speech' },
  { value: 'dialogue', label: 'Dialogue' },
  { value: 'sfx', label: 'Sound effects' },
  { value: 'stt', label: 'Speech to text' },
  { value: 'changer', label: 'Voice changer' },
  { value: 'dubbing', label: 'AI dubbing' },
]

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
  const navigate = useNavigate()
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
  const [mode, setMode] = useState<StudioMode>('single')
  const {
    group: userGroup,
    capabilities,
    actionReady,
    actionReason,
    actionModel,
  } = useUserVoiceContext()
  const formGroup = activeGroup || userGroup
  // A task the site does not sell (no model, no price, no credit reserve) is
  // a dead button for everyone; drop it instead of showing an apology page.
  // Group-only gaps stay visible so the panel can say which group to pick.
  const hasOfficialAccess =
    activeGroup === OFFICIAL_VOICE_GROUP ||
    speechGroups.some((item) => item.value === OFFICIAL_VOICE_GROUP)
  const visibleModes = MODES.filter((item) => {
    if (item.value === 'single' || item.value === 'works') return true
    if (item.value === 'sfx') return hasOfficialAccess
    const reason = actionReason(item.value)
    return !reason || reason === 'group_unavailable'
  })
  useEffect(() => {
    if (!visibleModes.some((item) => item.value === mode)) setMode('single')
  }, [mode, visibleModes])
  const models = capabilities.data?.models ?? []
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

  const singlePanel = activeGroup ? (
    // One scroll owner for the whole page. The voice panel used to scroll on
    // its own, which worked while it was the only thing below the toolbar;
    // the saved-voice cards added after it would otherwise be pushed past the
    // clipped edge on a phone, with no way to reach them.
    <div className='min-h-0 flex-1 overflow-y-auto'>
      <VoiceStudioGuide />
      <PlaygroundVoice
        voice={voice}
        groups={speechGroups}
        group={activeGroup}
        onGroupChange={setGroup}
      />
      <div className='mx-auto w-full max-w-7xl space-y-4 px-3 pt-4 pb-6 sm:px-4 md:px-8'>
        <VoiceProfilePanel
          group={activeGroup}
          config={voice.config}
          voiceName={voice.currentVoice?.name}
        />
        <VoiceCharacterPanel group={activeGroup} config={voice.config} />
      </div>
    </div>
  ) : (
    <div className='text-muted-foreground flex flex-1 items-center justify-center gap-2 py-20 text-sm'>
      {isLoading || isProbingSpeechGroups || isResolvingGroup ? (
        <Loader2 className='size-4 animate-spin' />
      ) : null}
      {t('Loading...')}
    </div>
  )

  return (
    <div className='berry-voice-studio flex min-h-0 flex-1 flex-col'>
      {/* On a phone a scrolling strip hides the last tabs; wrap into a grid so
          every task is visible without knowing to swipe. */}
      <div className='bg-card/60 shrink-0 border-b px-3 py-2.5 backdrop-blur-sm'>
        <div className='flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center'>
          <div className='bg-muted/60 grid grid-cols-3 gap-1 rounded-2xl border p-1 sm:inline-flex sm:flex-wrap sm:rounded-full'>
            {visibleModes.map((item) => (
              <Button
                key={item.value}
                size='sm'
                className='rounded-full px-3'
                variant={mode === item.value ? 'default' : 'ghost'}
                onClick={() => setMode(item.value)}
              >
                {t(item.label)}
              </Button>
            ))}
          </div>
          <Button
            size='sm'
            variant='outline'
            className='gap-1.5 rounded-full px-3.5 sm:ml-auto'
            onClick={() => void navigate({ to: '/voice-studio/clone' })}
          >
            <Mic className='size-3.5' aria-hidden='true' />
            {t('Clone a voice')}
          </Button>
        </div>
      </div>
      {mode === 'single' ? (
        singlePanel
      ) : (
        <div className='min-h-0 flex-1 overflow-y-auto p-4'>
          <div className='mx-auto w-full max-w-4xl space-y-4'>
            {mode === 'works' ? <WorkspaceGallery /> : null}
            {mode === 'tts' ? (
              <ActionUnavailable
                action='tts'
                ready={actionReady('tts')}
                reason={actionReason('tts')}
                checking={capabilities.isLoading}
                error={capabilities.error as Error | null}
                onRetry={() => void capabilities.refetch()}
              >
                <LongTtsForm
                  group={formGroup}
                  billingModel={actionModel('tts') ?? ''}
                  models={models}
                />
              </ActionUnavailable>
            ) : null}
            {mode === 'dialogue' ? (
              <ActionUnavailable
                action='dialogue'
                ready={actionReady('dialogue')}
                reason={actionReason('dialogue')}
                checking={capabilities.isLoading}
                error={capabilities.error as Error | null}
                onRetry={() => void capabilities.refetch()}
              >
                <DialogueForm
                  group={formGroup}
                  billingModel={actionModel('dialogue') ?? ''}
                  models={models}
                />
              </ActionUnavailable>
            ) : null}
            {mode === 'sfx' ? (
              <div className='space-y-4'>
                <OfficialSoundEffectPanel scope='user' />
                <OfficialAudioIsolationPanel scope='user' />
              </div>
            ) : null}
            {mode === 'stt' ? (
              <ActionUnavailable
                action='stt'
                ready={actionReady('stt')}
                reason={actionReason('stt')}
                checking={capabilities.isLoading}
                error={capabilities.error as Error | null}
                onRetry={() => void capabilities.refetch()}
              >
                <TranscriptionForm
                  billingModel={actionModel('stt') ?? ''}
                  limits={capabilities.data?.limits}
                />
              </ActionUnavailable>
            ) : null}
            {mode === 'changer' ? (
              <ActionUnavailable
                action='changer'
                ready={actionReady('changer')}
                reason={actionReason('changer')}
                checking={capabilities.isLoading}
                error={capabilities.error as Error | null}
                onRetry={() => void capabilities.refetch()}
              >
                <MediaTaskForm
                  kind='changer'
                  group={formGroup}
                  billingModel={actionModel('changer') ?? ''}
                  models={models}
                  limits={capabilities.data?.limits}
                />
              </ActionUnavailable>
            ) : null}
            {mode === 'dubbing' ? (
              <ActionUnavailable
                action='dubbing'
                ready={actionReady('dubbing')}
                reason={actionReason('dubbing')}
                checking={capabilities.isLoading}
                error={capabilities.error as Error | null}
                onRetry={() => void capabilities.refetch()}
              >
                <MediaTaskForm
                  kind='dubbing'
                  group={formGroup}
                  billingModel={actionModel('dubbing') ?? ''}
                  models={models}
                  limits={capabilities.data?.limits}
                />
              </ActionUnavailable>
            ) : null}
          </div>
        </div>
      )}
    </div>
  )
}
