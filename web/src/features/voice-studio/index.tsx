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
import { ChevronDown, Loader2, Mic } from 'lucide-react'
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { LoadingState } from '@/components/loading-state'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { getUserGroups, getUserVoices } from '@/features/playground/api'
import { PlaygroundVoice } from '@/features/playground/components/voice/playground-voice'
import {
  useOfficialVoiceCapabilities,
  type OfficialVoiceFeature,
} from '@/features/playground/hooks/use-official-voice-capabilities'
import { usePlaygroundVoice } from '@/features/playground/hooks/use-playground-voice'
import { useSpeechGroups } from '@/features/playground/hooks/use-speech-groups'
import {
  getVoiceProviderForModel,
  getVoiceProviderForVoice,
  isOfficialVoiceModel,
  OFFICIAL_VOICE_GROUP,
  preferredSpeechGroup,
  requiredVoiceModel,
} from '@/features/playground/lib/voice/voice-model-options'
import type {
  GroupOption,
  ModelOption,
  VoiceLibraryItem,
} from '@/features/playground/types'
import { useUserVoiceContext } from '@/features/voice-tools/use-user-voice-context'
import { ActionUnavailable } from '@/features/voice-tools/user-voice-jobs'
import { isCreatorStudio } from '@/lib/creator-studio'
import { cn } from '@/lib/utils'

import { VoiceStudioGuide } from './guide'

const VoiceProfilePanel = lazy(() =>
  import('./components/voice-profile-panel').then((module) => ({
    default: module.VoiceProfilePanel,
  }))
)
const VoiceCharacterPanel = lazy(() =>
  import('./components/voice-character-panel').then((module) => ({
    default: module.VoiceCharacterPanel,
  }))
)
const WorkspaceGallery = lazy(() =>
  import('@/features/voice-tools/workspace-gallery').then((module) => ({
    default: module.WorkspaceGallery,
  }))
)
const OfficialSoundEffectPanel = lazy(() =>
  import('@/features/voice-tools/official-tools').then((module) => ({
    default: module.OfficialSoundEffectPanel,
  }))
)
const OfficialAudioIsolationPanel = lazy(() =>
  import('@/features/voice-tools/official-tools').then((module) => ({
    default: module.OfficialAudioIsolationPanel,
  }))
)
const LongTtsForm = lazy(() =>
  import('@/features/voice-tools/user-voice-jobs').then((module) => ({
    default: module.LongTtsForm,
  }))
)
const DialogueForm = lazy(() =>
  import('@/features/voice-tools/user-voice-jobs').then((module) => ({
    default: module.DialogueForm,
  }))
)
const MediaTaskForm = lazy(() =>
  import('@/features/voice-tools/user-voice-jobs').then((module) => ({
    default: module.MediaTaskForm,
  }))
)
const TranscriptionForm = lazy(() =>
  import('@/features/voice-tools/user-voice-jobs').then((module) => ({
    default: module.TranscriptionForm,
  }))
)

const STUDIO_CACHE_KEY = 'newapi:voice-studio:groups:v1'

const TOOL_LABELS = {
  single: 'Single line',
  works: 'My works',
  tts: 'Long speech',
  dialogue: 'Dialogue',
  sfx: 'Sound effects',
  isolation: 'Audio isolation',
  stt: 'Speech to text',
  changer: 'Voice changer',
  dubbing: 'AI dubbing',
}

type StudioMode = keyof typeof TOOL_LABELS

const OFFICIAL_MODE_FEATURES: Partial<
  Record<StudioMode, OfficialVoiceFeature>
> = {
  sfx: 'sound_generation',
  isolation: 'audio_isolation',
  changer: 'voice_changer',
}

export interface CreatorVoiceSelection {
  group: string
  model: string
  voice: VoiceLibraryItem
  owned?: boolean
}

interface VoiceStudioProps {
  tool?: StudioMode
  requestedVoiceId?: string
  requestedVoiceSelection?: CreatorVoiceSelection
  initialDraft?: string
}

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
export function VoiceStudio(props: VoiceStudioProps) {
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
  const [openedVoiceTools, setOpenedVoiceTools] = useState<Set<string>>(
    () => new Set()
  )

  // Open on the first group that actually serves speech models. The
  // groups[0] fallback must wait for the probe: committing it while the probe
  // is still running pins the studio to a chat group (e.g. "Claude") that the
  // effect then never replaces once the speech group arrives.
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
  const mode =
    props.tool === 'isolation' && !isCreatorStudio
      ? 'single'
      : (props.tool ?? 'single')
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
  const models = capabilities.data?.models ?? []
  const voice = usePlaygroundVoice({
    group: activeGroup,
    messages: [],
    modelsByGroup,
  })
  const { config, isCatalogLoading, selectLibraryVoice, updateConfig } = voice
  const officialModel =
    modelsByGroup[OFFICIAL_VOICE_GROUP]?.find((item) =>
      isOfficialVoiceModel(item.value)
    )?.value ?? ''
  const official = useOfficialVoiceCapabilities(
    officialModel || config.model,
    OFFICIAL_VOICE_GROUP,
    activeGroup === OFFICIAL_VOICE_GROUP ? voice.catalog : undefined
  )
  const visibleModes = (Object.keys(TOOL_LABELS) as StudioMode[]).filter(
    (item) => {
      if (item === 'sfx') {
        return hasOfficialAccess && official.supports('sound_generation')
      }
      if (item === 'isolation') {
        return official.supports('audio_isolation')
      }
      if (item === 'changer' && !official.supports('voice_changer')) {
        return false
      }
      if (item === mode || item === 'single' || item === 'works') return true
      const reason = actionReason(item)
      return !reason || reason === 'group_unavailable'
    }
  )
  const modeFeature = OFFICIAL_MODE_FEATURES[mode]
  const modeAvailable = !modeFeature || official.supports(modeFeature)

  const requestedVoiceSelection = props.requestedVoiceSelection
  const ownedVoiceId = requestedVoiceSelection?.owned
    ? requestedVoiceSelection.voice.voice_id
    : props.requestedVoiceId
  const ownedVoiceGroup = requestedVoiceSelection?.group ?? OFFICIAL_VOICE_GROUP
  const ownedVoiceModel = requestedVoiceSelection
    ? (requiredVoiceModel(requestedVoiceSelection.voice) ??
      requestedVoiceSelection.model)
    : config.model
  // The editor can still hold the previous group's catalog during a switch.
  const {
    data: ownedVoiceCatalog,
    isFetching: isCheckingOwnedVoice,
    isFetchedAfterMount: hasCheckedOwnedVoice,
    isError: ownedVoiceCheckFailed,
  } = useQuery({
    queryKey: [
      'voice-studio-owned-voice',
      ownedVoiceGroup,
      ownedVoiceModel,
      ownedVoiceId,
    ],
    queryFn: () => getUserVoices(ownedVoiceModel, ownedVoiceGroup),
    enabled: Boolean(
      ownedVoiceId &&
      ownedVoiceModel &&
      (!requestedVoiceSelection || requestedVoiceSelection.owned) &&
      mode === 'single' &&
      !isLoading &&
      !isProbingSpeechGroups &&
      activeGroup === ownedVoiceGroup &&
      config.model === ownedVoiceModel
    ),
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    meta: { errorToast: false },
  })
  const applyOwnedVoice = useCallback(
    (voiceId: string): boolean => {
      if (isCatalogLoading || isCheckingOwnedVoice || !hasCheckedOwnedVoice) {
        return false
      }
      const ownedVoice = ownedVoiceCatalog?.voices.find(
        (item) => item.voice_id === voiceId && item.owned_by_me
      )
      let reason: string | undefined
      if (ownedVoice?.verification_required) reason = t('Needs verification')
      else if (ownedVoice?.status === 'stowed') reason = t('Stowed')
      else if (ownedVoice?.status === 'failed') reason = t('Failed')
      else if (ownedVoice?.status === 'processing') reason = t('Processing')

      if (ownedVoiceCheckFailed || !ownedVoice || reason) {
        toast.error(t('The selected voice is not ready or available'), {
          description: reason,
        })
      } else {
        updateConfig('voiceId', ownedVoice.voice_id)
      }
      return true
    },
    [
      hasCheckedOwnedVoice,
      isCatalogLoading,
      isCheckingOwnedVoice,
      ownedVoiceCatalog,
      ownedVoiceCheckFailed,
      t,
      updateConfig,
    ]
  )
  const appliedSelection = useRef<CreatorVoiceSelection | undefined>(undefined)
  useEffect(() => {
    if (
      !requestedVoiceSelection ||
      mode !== 'single' ||
      isLoading ||
      isProbingSpeechGroups ||
      appliedSelection.current === requestedVoiceSelection
    ) {
      return
    }

    const {
      group: requestedGroup,
      model,
      owned,
      voice: requestedVoice,
    } = requestedVoiceSelection
    const requestedModel = requiredVoiceModel(requestedVoice) ?? model
    const provider = getVoiceProviderForModel(requestedModel)
    if (
      !requestedVoice.voice_id ||
      (!owned && requestedVoice.verification_required) ||
      !provider ||
      getVoiceProviderForVoice(requestedVoice, provider) !== provider ||
      !probedGroups.some((item) => item.value === requestedGroup) ||
      !probedModels[requestedGroup]?.some(
        (item) => item.value === requestedModel
      )
    ) {
      return
    }

    if (activeGroup !== requestedGroup) {
      setGroup(requestedGroup)
      return
    }
    if (config.model !== requestedModel) {
      updateConfig('model', requestedModel)
      return
    }
    if (owned) {
      if (applyOwnedVoice(requestedVoice.voice_id)) {
        appliedSelection.current = requestedVoiceSelection
      }
      return
    }
    appliedSelection.current = requestedVoiceSelection
    selectLibraryVoice(requestedVoice)
  }, [
    activeGroup,
    applyOwnedVoice,
    config.model,
    isLoading,
    isProbingSpeechGroups,
    mode,
    probedGroups,
    probedModels,
    requestedVoiceSelection,
    selectLibraryVoice,
    updateConfig,
  ])

  const selectedRequestedVoice = useRef<string | undefined>(undefined)
  useEffect(() => {
    const voiceId = props.requestedVoiceId
    if (
      !voiceId ||
      requestedVoiceSelection ||
      mode !== 'single' ||
      selectedRequestedVoice.current === voiceId
    ) {
      return
    }
    if (!speechGroups.some((item) => item.value === OFFICIAL_VOICE_GROUP)) {
      return
    }
    if (activeGroup !== OFFICIAL_VOICE_GROUP) {
      setGroup(OFFICIAL_VOICE_GROUP)
      return
    }
    if (applyOwnedVoice(voiceId)) selectedRequestedVoice.current = voiceId
  }, [
    activeGroup,
    applyOwnedVoice,
    mode,
    props.requestedVoiceId,
    requestedVoiceSelection,
    speechGroups,
  ])

  useEffect(() => {
    if (!activeGroup || !hasProbe) return
    writeStudioCache({
      groups: probedGroups,
      modelsByGroup: probedModels,
      group: activeGroup,
    })
  }, [activeGroup, hasProbe, probedGroups, probedModels])

  const profilePanel = (
    <VoiceProfilePanel
      group={activeGroup}
      config={voice.config}
      voiceName={voice.currentVoice?.name}
    />
  )
  const characterPanel = (
    <VoiceCharacterPanel group={activeGroup} config={voice.config} />
  )
  const savedVoiceTools = isCreatorStudio ? (
    <div className='grid gap-2'>
      {[
        { id: 'profiles', title: t('Voice profiles'), panel: profilePanel },
        {
          id: 'characters',
          title: t('Character voices'),
          panel: characterPanel,
        },
      ].map(({ id, title, panel }) => (
        <Collapsible
          key={id}
          className='min-w-0'
          onOpenChange={(open) => {
            if (!open) return
            setOpenedVoiceTools((current) => {
              if (current.has(id)) return current
              const next = new Set(current)
              next.add(id)
              return next
            })
          }}
        >
          <CollapsibleTrigger className='group/voice-tool hover:bg-muted/50 flex min-h-10 w-full items-center justify-between gap-2 rounded-lg border px-3 text-left text-sm font-medium transition-colors'>
            {title}
            <ChevronDown
              className='size-4 shrink-0 transition-transform group-data-[panel-open]/voice-tool:rotate-180 motion-reduce:transition-none'
              aria-hidden='true'
            />
          </CollapsibleTrigger>
          <CollapsibleContent keepMounted className='pt-2'>
            {openedVoiceTools.has(id) ? (
              <Suspense
                fallback={<LoadingState className='min-h-24' size='sm' />}
              >
                {panel}
              </Suspense>
            ) : null}
          </CollapsibleContent>
        </Collapsible>
      ))}
    </div>
  ) : null

  const singlePanel = activeGroup ? (
    <div
      className={cn(
        'min-h-0 flex-1',
        isCreatorStudio ? 'flex flex-col' : 'overflow-y-auto'
      )}
    >
      {!isCreatorStudio && <VoiceStudioGuide fish={official.isFish} />}
      <PlaygroundVoice
        voice={voice}
        groups={speechGroups}
        group={activeGroup}
        onGroupChange={setGroup}
        savedVoiceTools={savedVoiceTools}
        initialDraft={props.initialDraft}
      />
      {!isCreatorStudio && (
        <div className='mx-auto w-full max-w-7xl space-y-4 px-3 pt-4 pb-6 sm:px-4 md:px-8'>
          {profilePanel}
          {characterPanel}
        </div>
      )}
    </div>
  ) : (
    <div className='text-muted-foreground flex flex-1 items-center justify-center gap-2 py-20 text-sm'>
      {isLoading || isProbingSpeechGroups ? (
        <>
          <Loader2 className='size-4 animate-spin' aria-hidden='true' />
          {t('Loading...')}
        </>
      ) : (
        t('No speech model is available in this group yet.')
      )}
    </div>
  )

  return (
    <div
      className={cn(
        'flex min-h-0 flex-1 flex-col',
        !isCreatorStudio && 'berry-voice-studio'
      )}
    >
      {/* On a phone a scrolling strip hides the last tabs; wrap into a grid so
          every task is visible without knowing to swipe. */}
      <div
        className={cn(
          'bg-card/60 shrink-0 border-b px-3 py-2.5 backdrop-blur-sm',
          isCreatorStudio && 'hidden'
        )}
      >
        <div className='flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center'>
          <div
            className={cn(
              'grid grid-cols-3 gap-1 sm:inline-flex sm:flex-wrap',
              !isCreatorStudio &&
                'bg-muted/60 rounded-2xl border p-1 sm:rounded-full'
            )}
          >
            {visibleModes.map((item) => (
              <Button
                key={item}
                size='sm'
                className={cn('px-3', !isCreatorStudio && 'rounded-full')}
                variant={mode === item ? 'default' : 'ghost'}
                aria-pressed={mode === item}
                onClick={() =>
                  void navigate({ to: '/voice-studio', search: { tool: item } })
                }
              >
                {t(TOOL_LABELS[item])}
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
          <Suspense
            fallback={
              <LoadingState className='min-h-40' message={t('Loading...')} />
            }
          >
            <div
              className={cn(
                'mx-auto w-full space-y-4',
                isCreatorStudio && mode === 'works' ? 'max-w-6xl' : 'max-w-4xl'
              )}
            >
              {isCreatorStudio && (
                <h1 className='text-2xl font-semibold tracking-tight'>
                  {t(mode === 'works' ? 'Assets' : TOOL_LABELS[mode])}
                </h1>
              )}
              {!modeAvailable ? (
                <p className='text-muted-foreground text-sm' role='status'>
                  {t(
                    'This tool is not available with the active Fish voice pool.'
                  )}
                </p>
              ) : null}
              {mode === 'works' && modeAvailable ? (
                <WorkspaceGallery
                  presentation={isCreatorStudio ? 'list' : 'card'}
                />
              ) : null}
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
              {mode === 'sfx' && modeAvailable && hasOfficialAccess ? (
                <>
                  <OfficialSoundEffectPanel scope='user' />
                  {!isCreatorStudio && (
                    <OfficialAudioIsolationPanel scope='user' />
                  )}
                </>
              ) : null}
              {mode === 'isolation' && modeAvailable && hasOfficialAccess && (
                <OfficialAudioIsolationPanel scope='user' />
              )}
              {(mode === 'sfx' || mode === 'isolation') &&
              !hasOfficialAccess ? (
                <p className='text-muted-foreground text-sm' role='status'>
                  {t(
                    isLoading || isProbingSpeechGroups
                      ? 'Loading...'
                      : 'None of your groups include this feature. Contact the site owner in the QQ group to have it opened for your account.'
                  )}
                </p>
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
          </Suspense>
        </div>
      )}
    </div>
  )
}
