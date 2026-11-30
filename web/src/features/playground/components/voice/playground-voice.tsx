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
  Archive,
  ChevronDown,
  ChevronUp,
  Cloud,
  Copy,
  Download,
  Globe,
  LibraryBig,
  Link2Off,
  ListChecks,
  Loader2,
  Lock,
  Mic,
  Pencil,
  Play,
  Plus,
  Search,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  X,
} from 'lucide-react'
import { Fragment, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { toIntlLocale } from '@/i18n/languages'
import { cn } from '@/lib/utils'

import { getAudioEffectsCatalog, getOfficialCloneQuota } from '../../api'
import type { usePlaygroundVoice } from '../../hooks/use-playground-voice'
import {
  isSpeechSegmentationMode,
  SEGMENT_CHAR_OPTIONS,
  segmentSpeechText,
} from '../../lib/voice/speech-segments'
import { isSpeechFilter } from '../../lib/voice/speech-text'
import { translateVoiceAccent } from '../../lib/voice/voice-library-labels'
import {
  getVoiceModelCapabilities,
  modelSupportsOfficialTags,
  type VoiceModelCapabilities,
} from '../../lib/voice/voice-model-capabilities'
import {
  groupVoiceModels,
  getVoiceProviderForModel,
  getVoiceProviderForVoice,
  getVoiceSpeedRange,
  isOfficialVoice,
  OFFICIAL_VOICE_GROUP,
  THIRD_PARTY_VOICE_GROUP,
  VOICE_PROVIDER_OPTIONS,
  type VoiceProvider,
  type VoiceModelTier,
} from '../../lib/voice/voice-model-options'
import type {
  GroupOption,
  VoiceAudioEffects,
  VoiceGeneration,
  VoiceLibraryItem,
  VoiceOption,
} from '../../types'
import { OfficialDictionaryPicker } from './official-dictionary-picker'
import { PronunciationEditor } from './playground-voice-pronunciations'
import { VoiceCloneDialog } from './voice-clone-dialog'
import { VoiceDesignDialog } from './voice-design-dialog'
import { VoiceLibraryDialog } from './voice-library-dialog'

// Voice-card labels are display metadata only: they never reach the TTS
// request. They are set after cloning, the way the provider's own console
// works.
const LABEL_LANGUAGES = [
  'Chinese',
  'English',
  'Japanese',
  'Korean',
  'Vietnamese',
  'Spanish',
  'French',
  'German',
  'Portuguese',
  'Russian',
]
const LABEL_ACCENTS = [
  'mandarin',
  'cantonese',
  'standard',
  'beijing',
  'taiwanese',
  'sichuan',
  'northeastern',
  'american',
  'british',
  'australian',
  'canadian',
  'indian',
  'irish',
  'scottish',
  'new_zealand',
  'south_african',
  'transatlantic',
  'european',
  'italian',
  'german',
  'french',
  'spanish',
  'russian',
]

interface PlaygroundVoiceProps {
  voice: ReturnType<typeof usePlaygroundVoice>
  groups: GroupOption[]
  group: string
  onGroupChange: (group: string) => void
}

interface GenerationPlayIconProps {
  loading: boolean
  speaking: boolean
}

interface SelectableVoice {
  value: string
  label: string
  disabled?: boolean
}

function GenerationPlayIcon({ loading, speaking }: GenerationPlayIconProps) {
  if (loading) return <Loader2 className='size-4 animate-spin' />
  if (speaking) return <Square className='size-4' />
  return <Play className='size-4' />
}

/** Shared clones shown before the "show all" control; two full rows on xl. */
const SHARED_VOICE_PREVIEW = 6

function voiceStatusLabel(
  voice: VoiceOption,
  t: (key: string) => string
): string | null {
  if (voice.status === 'processing') return t('Processing')
  if (voice.status === 'failed') return t('Failed')
  if (voice.status === 'stowed') return t('Stowed')
  return null
}

/** Official clones serve through the ElevenLabs account and can be stowed. */
function isOfficialClone(voice: VoiceOption): boolean {
  return voice.engine === 'official'
}

/** Stowed official clones must be enabled before they can synthesize. */
function isUnusableVoice(voice: VoiceOption): boolean {
  return voice.status === 'failed' || voice.status === 'stowed'
}

/** Matches a lowercased search query against the labels the card shows. */
function voiceMatchesQuery(voice: VoiceOption, query: string): boolean {
  if (!query) return true
  return [
    voice.name,
    voice.labels?.language,
    voice.labels?.gender,
    voice.status,
    voice.visibility,
    voice.engine,
  ]
    .filter(Boolean)
    .some((value) => String(value).toLowerCase().includes(query))
}

interface TuningSliderProps {
  label: string
  value: number
  min: number
  max: number
  step: number
  disabled?: boolean
  format: (value: number) => string
  onChange: (value: number) => void
}

function TuningSlider({
  label,
  value,
  min,
  max,
  step,
  disabled,
  format,
  onChange,
}: TuningSliderProps) {
  return (
    <div className={cn('space-y-1.5', disabled && 'opacity-50')}>
      <div className='flex items-center justify-between text-xs'>
        <span className='font-medium'>{label}</span>
        <span className='text-muted-foreground tabular-nums'>
          {format(value)}
        </span>
      </div>
      <Slider
        disabled={disabled}
        max={max}
        min={min}
        step={step}
        value={[value]}
        onValueChange={(next) => {
          const first = Array.isArray(next) ? next[0] : next
          if (typeof first === 'number') onChange(first)
        }}
      />
    </div>
  )
}

const NO_EFFECT = 'none'

/** Official-route post-processing: catalog picks plus the distance/pan knobs. */
function AudioEffectsSection(props: {
  value?: VoiceAudioEffects
  onChange: (next: VoiceAudioEffects | undefined) => void
}) {
  const { t } = useTranslation()
  const catalog = useQuery({
    queryKey: ['audio-effects-catalog'],
    queryFn: () => getAudioEffectsCatalog(),
    staleTime: 10 * 60 * 1000,
  })
  const effects = props.value
  const update = (patch: Partial<VoiceAudioEffects>) => {
    const next = { ...effects, ...patch }
    // A zeroed knob means "leave it to the upstream", so never send it.
    if (!next.filterPresetId) delete next.filterPresetId
    if (!next.environmentId) delete next.environmentId
    if (!next.sendLevel) delete next.sendLevel
    if (!next.backgroundNoiseId) delete next.backgroundNoiseId
    if (!next.distance) delete next.distance
    if (!next.pan) delete next.pan
    props.onChange(Object.keys(next).length ? next : undefined)
  }
  const presets = catalog.data?.filter_presets ?? []
  const environments = catalog.data?.environments ?? []
  const noises = catalog.data?.background_noises ?? []
  const select = (
    label: string,
    current: string | undefined,
    entries: { id: string; name: string }[],
    pick: (value: string | undefined) => Partial<VoiceAudioEffects>
  ) => (
    <label className='space-y-1 text-xs'>
      <span className='font-medium'>{label}</span>
      <Select
        value={current ?? NO_EFFECT}
        onValueChange={(value) => {
          if (!value) return
          update(pick(value === NO_EFFECT ? undefined : value))
        }}
      >
        <SelectTrigger className='w-full'>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NO_EFFECT}>{t('None')}</SelectItem>
          {entries.map((entry) => (
            <SelectItem key={entry.id} value={entry.id}>
              {entry.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  )
  return (
    <div className='space-y-3 rounded-lg border p-3'>
      <span className='text-xs font-medium'>{t('Audio effects')}</span>
      {catalog.isLoading ? (
        <p className='text-muted-foreground text-xs'>
          {t('Loading the effect catalog…')}
        </p>
      ) : null}
      <div className='grid gap-3 sm:grid-cols-3'>
        {select(
          t('Filter preset'),
          effects?.filterPresetId,
          presets,
          (value) => ({ filterPresetId: value })
        )}
        {select(
          t('Environment'),
          effects?.environmentId,
          environments,
          (value) => ({ environmentId: value })
        )}
        {select(
          t('Background noise'),
          effects?.backgroundNoiseId,
          noises,
          (value) => ({ backgroundNoiseId: value })
        )}
      </div>
      {effects?.environmentId ? (
        <TuningSlider
          format={(value) => `${Math.round(value * 100)}%`}
          label={t('Reverb level')}
          max={1}
          min={0}
          step={0.05}
          value={effects.sendLevel ?? 1}
          onChange={(value) => update({ sendLevel: value })}
        />
      ) : null}
      <div className='grid gap-3 sm:grid-cols-2'>
        <TuningSlider
          format={(value) => `${Math.round(value * 100)}%`}
          label={t('Distance')}
          max={1}
          min={0}
          step={0.05}
          value={effects?.distance ?? 0}
          onChange={(value) => update({ distance: value })}
        />
        <TuningSlider
          format={(value) => value.toFixed(2)}
          label={t('Pan')}
          max={1}
          min={-1}
          step={0.05}
          value={effects?.pan ?? 0}
          onChange={(value) => update({ pan: value })}
        />
      </div>
      <p className='text-muted-foreground text-xs'>
        {t('Effects apply to the official speech route only.')}
      </p>
    </div>
  )
}

function voiceTuningNote(
  caps: VoiceModelCapabilities,
  provider: VoiceProvider | undefined,
  t: (key: string) => string
): string {
  if (provider === 'minimax') {
    return t('MiniMax voices support speed, pitch and volume.')
  }
  if (provider === 'capcut') {
    return t('CapCut voices support speed and pitch.')
  }
  if (!caps.style && !caps.speed) {
    return t(
      'This model only applies stability and similarity. Square-bracket tags are accepted only by official voices.'
    )
  }
  if (caps.latencyFirst) {
    return t('Flash and Turbo models trade some expression for lower latency.')
  }
  return t(
    'These settings are saved with your voice choice and also apply to playground read-aloud.'
  )
}

// Chinese RP players pick a voice by "中文女声 / 中文男声" long before they care
// about the name, so the preset list is split that way instead of being one
// 80-row column. The catalog marks language with a code (zh, en) and the
// curated official names carry it in brackets (（中文）、（粤语）).
type PresetSection = 'zh-female' | 'zh-male' | 'en-female' | 'en-male' | 'other'

const PRESET_SECTION_ORDER: PresetSection[] = [
  'zh-female',
  'zh-male',
  'en-female',
  'en-male',
  'other',
]

const PRESET_SECTION_LABELS: Record<PresetSection, string> = {
  'zh-female': 'Chinese female voices',
  'zh-male': 'Chinese male voices',
  'en-female': 'English female voices',
  'en-male': 'English male voices',
  other: 'Other voices',
}

function presetSection(item: VoiceOption): PresetSection {
  const language = (item.labels?.language ?? '').toLowerCase()
  const gender = (item.labels?.gender ?? '').toLowerCase()
  const name = item.name
  const chinese =
    language.startsWith('zh') ||
    language === 'chinese' ||
    /（中文|（粤语|台湾腔|中文）/.test(name)
  const english =
    !chinese && (language.startsWith('en') || language === 'english')
  const female = gender === 'female' || name.includes('女声')
  const male = !female && (gender === 'male' || name.includes('男声'))
  if (chinese && female) return 'zh-female'
  if (chinese && male) return 'zh-male'
  if (english && female) return 'en-female'
  if (english && male) return 'en-male'
  return 'other'
}

/** Curated names read "Evan · 男声 · 温暖可信"; raw account names read
 * "Matt - Deep Authoritative Narrator". Curated ones go first in a section. */
function isCuratedVoiceName(name: string): boolean {
  return name.includes(' · ')
}

// Tags the official engine acts on; the adapter maps the Chinese spelling to
// the English tag, so the button inserts what the user can read.
const EMOTION_TAGS = [
  '笑',
  '咯咯笑',
  '叹气',
  '低语',
  '哭',
  '大喊',
  '尖叫',
  '喘气',
  '清嗓子',
] as const

export function PlaygroundVoice({
  voice,
  groups,
  group,
  onGroupChange,
}: PlaygroundVoiceProps) {
  const { t, i18n } = useTranslation()
  const intlLocale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const [text, setText] = useState('')
  const textRef = useRef<HTMLTextAreaElement>(null)
  const [cloneOpen, setCloneOpen] = useState(false)
  const [designOpen, setDesignOpen] = useState(false)
  const [remixVoiceId, setRemixVoiceId] = useState('')
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<VoiceOption | null>(null)
  const [pendingPublic, setPendingPublic] = useState<VoiceOption | null>(null)
  const [restoringVoiceId, setRestoringVoiceId] = useState<string | null>(null)
  const [pendingStow, setPendingStow] = useState<VoiceOption | null>(null)
  const [isStowing, setIsStowing] = useState(false)
  const [renameTarget, setRenameTarget] = useState<VoiceOption | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [labelLanguage, setLabelLanguage] = useState('')
  const [labelGender, setLabelGender] = useState('')
  const [labelAccent, setLabelAccent] = useState('')
  const [isRenaming, setIsRenaming] = useState(false)
  const [pendingGeneration, setPendingGeneration] =
    useState<VoiceGeneration | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [voiceQuery, setVoiceQuery] = useState('')
  const [sharedVoicesExpanded, setSharedVoicesExpanded] = useState(false)
  const [historySelectMode, setHistorySelectMode] = useState(false)
  const [selectedHistoryKeys, setSelectedHistoryKeys] = useState<Set<string>>(
    new Set()
  )
  const [pendingHistoryBatch, setPendingHistoryBatch] = useState(false)
  const [isDeletingBatch, setIsDeletingBatch] = useState(false)

  const {
    config,
    models,
    catalog,
    currentVoice,
    isCatalogLoading,
    isGenerating,
    modelAvailable,
    generations,
    isHistoryLoading,
    loadingGenerationKey,
    batchProgress,
    speakingKey,
    updateConfig,
    updateSettings,
    selectLibraryVoice,
    generate,
    generateBatch,
    cancelBatch,
    playGeneration,
    downloadGeneration,
    shareGeneration,
    unshareGeneration,
    deleteGeneration,
    deleteGenerations,
    stopAudio,
    removeVoice,
    cloneVoice,
    cloneOfficialVoice,
    adoptDesignVoice,
    promoteVoice,
    renameVoice,
    restoreVoice,
    setVoiceVisibility,
    stowVoice,
    reloadCatalog,
  } = voice

  const presets = useMemo(
    () => catalog.voices.filter((item) => item.source !== 'cloned'),
    [catalog.voices]
  )
  const cloned = useMemo(
    () => catalog.voices.filter((item) => item.source === 'cloned'),
    [catalog.voices]
  )
  // 自己的克隆音色单独置顶，省得在一长串站内共享音色里找；其余克隆音色
  // 仍然是全站共享的。没有归属信息时（旧接口/未登录）全部落到共享分组。
  const myCloned = useMemo(
    () => cloned.filter((item) => item.owned_by_me),
    [cloned]
  )
  // Remix works on voices the account holds and the caller owns: official
  // clones (recording or one-sentence) that are currently usable.
  const remixableVoices = useMemo(
    () =>
      myCloned
        .filter((item) => item.engine === 'official' && item.status === 'done')
        .map((item) => ({ voice_id: item.voice_id, name: item.name })),
    [myCloned]
  )
  const sharedCloned = useMemo(
    () => cloned.filter((item) => !item.owned_by_me),
    [cloned]
  )
  // A site can accumulate dozens of clones. Own voices stay visible; shared
  // ones start folded to a few rows and open fully while searching.
  const normalizedVoiceQuery = voiceQuery.trim().toLowerCase()
  const filteredMyCloned = useMemo(
    () =>
      myCloned.filter((item) => voiceMatchesQuery(item, normalizedVoiceQuery)),
    [myCloned, normalizedVoiceQuery]
  )
  const filteredSharedCloned = useMemo(
    () =>
      sharedCloned.filter((item) =>
        voiceMatchesQuery(item, normalizedVoiceQuery)
      ),
    [sharedCloned, normalizedVoiceQuery]
  )
  const visibleSharedCloned =
    normalizedVoiceQuery || sharedVoicesExpanded
      ? filteredSharedCloned
      : filteredSharedCloned.slice(0, SHARED_VOICE_PREVIEW)
  const customVoicesEmpty =
    normalizedVoiceQuery !== '' &&
    filteredMyCloned.length === 0 &&
    filteredSharedCloned.length === 0
  const customVoiceGroups = [
    { key: 'mine', label: t('Your voices'), items: filteredMyCloned },
    { key: 'shared', label: t('Shared voices'), items: visibleSharedCloned },
  ].filter((group) => group.items.length > 0)

  // 自己的第三方克隆在「语音-官方」分组里用不了。用户不用重新录音：可以让这个
  // 音色自己念一段样本，再拿它去建一个官方克隆。
  const selectedClonedVoice = cloned.find(
    (item) => item.voice_id === config.voiceId
  )
  const promotableVoice =
    group === OFFICIAL_VOICE_GROUP &&
    selectedClonedVoice?.owned_by_me === true &&
    !isOfficialVoice(selectedClonedVoice)
      ? selectedClonedVoice
      : undefined
  const [promoteOpen, setPromoteOpen] = useState(false)
  const [promoting, setPromoting] = useState(false)
  // The limits are site-wide and move as other users clone, so the confirm
  // text quotes the numbers the server just reported instead of hardcoding
  // last month's plan.
  const promoteQuotaQuery = useQuery({
    queryKey: ['official-clone-quota', config.model, group],
    queryFn: () => getOfficialCloneQuota(config.model, group),
    enabled: promoteOpen && !!config.model,
    staleTime: 0,
    retry: 1,
    retryDelay: 1500,
  })
  const promoteQuota = promoteQuotaQuery.data
  let promoteQuotaLine = ''
  if (promoteQuota) {
    promoteQuotaLine = t(
      'This uses 1 of the {{slots}} official slots ({{slotsLeft}} left) and 1 of the {{edits}} creates or enables this month ({{editsLeft}} left).',
      {
        slots: promoteQuota.account.slot_limit,
        slotsLeft: Math.max(
          0,
          promoteQuota.account.slot_limit - promoteQuota.account.slots_used
        ),
        edits: promoteQuota.account.edit_limit,
        editsLeft: Math.max(
          0,
          promoteQuota.account.edit_limit - promoteQuota.account.edits_used
        ),
      }
    )
  } else if (promoteQuotaQuery.isError) {
    // 读不到名额不代表这一步一定失败，别直接拦住；说清楚慢在哪就够了。
    promoteQuotaLine = t(
      'The official slots could not be read just now (the voice provider is slow). If this step fails, wait a minute and try it again.'
    )
  }
  const confirmPromote = async () => {
    if (!promotableVoice) return
    setPromoting(true)
    const ok = await promoteVoice(promotableVoice.voice_id)
    setPromoting(false)
    if (ok) setPromoteOpen(false)
  }

  const latest = generations[0]
  const historyClips = generations.slice(1)
  const selectedHistoryClips = historyClips.filter((item) =>
    selectedHistoryKeys.has(item.key)
  )
  const allHistorySelected =
    historyClips.length > 0 &&
    selectedHistoryClips.length === historyClips.length
  const segments = useMemo(
    () => segmentSpeechText(text, config.segmentChars, config.segmentationMode),
    [text, config.segmentChars, config.segmentationMode]
  )
  const segmentCharItems = useMemo(
    () =>
      SEGMENT_CHAR_OPTIONS.map((value) => ({
        value: String(value),
        label: t('{{value}} characters', { value: value.toLocaleString() }),
      })),
    [t]
  )
  const segmentationModeItems = useMemo(
    () => [
      { value: 'auto', label: t('Split by sentence') },
      { value: 'line', label: t('One segment per line') },
    ],
    [t]
  )
  const selectedProvider = getVoiceProviderForModel(config.model)
  const selectedVoiceProvider = getVoiceProviderForVoice(
    currentVoice ?? (config.voiceId ? { voice_id: config.voiceId } : undefined),
    voice.voiceProvider ?? selectedProvider
  )
  const voiceProviderMismatch = voice.providerMismatch
  // Cloning is addressed by model+group, and every speech channel here keeps
  // its own clone list, so the entry point only needs an available model.
  // Never leave the button silently dead: a stale saved model (or a failed
  // clone-list refresh) used to disable it, so a click did nothing at all.
  // The button therefore always stays clickable and self-heals the model.
  const firstAvailableModel = models[0]?.value
  const canCloneVoice = modelAvailable || !!firstAvailableModel
  const openCloneDialog = () => {
    if (!modelAvailable && firstAvailableModel) {
      updateConfig('model', firstAvailableModel)
    }
    if (!config.model && !firstAvailableModel) {
      toast.error(
        t(
          'No speech model is available for this account yet. Refresh the page and try again.'
        )
      )
      return
    }
    setCloneOpen(true)
  }
  const openRemixDialog = (voiceId: string) => {
    setRemixVoiceId(voiceId)
    setDesignOpen(true)
  }
  const canGenerate =
    !!config.model &&
    voice.modelAvailable &&
    !!config.voiceId &&
    !voiceProviderMismatch &&
    text.trim().length > 0 &&
    !isGenerating
  // Cloned voices are rendered by the channel that serves the selected model,
  // so the tuning panel follows the model family rather than the clone itself.
  const usesMiniMaxSettings = selectedVoiceProvider === 'minimax'
  const usesCapCutSettings = selectedVoiceProvider === 'capcut'
  const caps = getVoiceModelCapabilities(config.model)
  const speedRange = getVoiceSpeedRange(selectedProvider)
  const supportedSpeed = Math.min(
    speedRange.max,
    Math.max(speedRange.min, config.settings.speed)
  )
  let tuningProvider = selectedProvider
  if (usesMiniMaxSettings) tuningProvider = 'minimax'
  else if (usesCapCutSettings) tuningProvider = 'capcut'
  const tuning = config.settings
  const speechFilterItems = useMemo(
    () => [
      { value: 'all', label: t('All text') },
      { value: 'quotes', label: t('Quotes only') },
      { value: 'no-actions', label: t('Skip *actions*') },
      { value: 'quotes-no-actions', label: t('Quotes, skip actions') },
    ],
    [t]
  )
  const tuningNote = voiceTuningNote(caps, tuningProvider, t)
  const officialVoiceNames = modelSupportsOfficialTags(config.model)
    ? [
        ...presets.filter((item) => item.official).map((item) => item.name),
        ...(config.libraryVoice?.official ? [config.libraryVoice.name] : []),
      ]
    : []
  const selectedVoiceIsOfficial =
    config.libraryVoice?.official === true ||
    presets.some(
      (item) => item.voice_id === config.voiceId && item.official === true
    )
  // Group changes never rewrite the saved voice or model. A preset from the
  // other group, a clone or a saved model that this group cannot serve is
  // reported at generate time with the reason, so the selection the user sees
  // is always the one they will get.
  const selectedLibraryVoice =
    config.libraryVoice?.voice_id === config.voiceId
      ? config.libraryVoice
      : undefined
  const showLibraryVoice =
    !!selectedLibraryVoice &&
    !catalog.voices.some(
      (item) => item.voice_id === selectedLibraryVoice.voice_id
    )
  const matchesSelectedProvider = (item: VoiceOption | VoiceLibraryItem) =>
    !!selectedProvider &&
    getVoiceProviderForVoice(item, selectedProvider) === selectedProvider
  const selectableMyCloned = myCloned.filter(matchesSelectedProvider)
  const selectableSharedCloned = sharedCloned.filter(matchesSelectedProvider)
  const selectablePresets = presets.filter(matchesSelectedProvider)
  const presetSections = PRESET_SECTION_ORDER.map((section) => ({
    section,
    items: selectablePresets
      .filter((item) => presetSection(item) === section)
      .sort(
        (a, b) =>
          Number(isCuratedVoiceName(b.name)) -
          Number(isCuratedVoiceName(a.name))
      ),
  })).filter((entry) => entry.items.length > 0)
  const hasVoices =
    selectableMyCloned.length > 0 ||
    selectableSharedCloned.length > 0 ||
    selectablePresets.length > 0
  const unavailableLibraryVoice =
    selectedLibraryVoice &&
    showLibraryVoice &&
    !matchesSelectedProvider(selectedLibraryVoice)
  let libraryVoiceLabel = selectedLibraryVoice?.name ?? ''
  if (selectedLibraryVoice && isOfficialVoice(selectedLibraryVoice)) {
    libraryVoiceLabel = `${selectedLibraryVoice.name} · ${t('Official')}`
  }
  if (unavailableLibraryVoice && selectedLibraryVoice) {
    libraryVoiceLabel = t('{{name}} · select a matching provider first', {
      name: selectedLibraryVoice.name,
    })
  }
  // Base UI resolves the trigger label from this map, not from the mounted
  // items (the popup is only rendered when open). Without it the trigger
  // would print the raw voice id.
  const voiceItems = useMemo(() => {
    const items: SelectableVoice[] = []
    if (selectedLibraryVoice && showLibraryVoice) {
      items.push({
        value: selectedLibraryVoice.voice_id,
        label: libraryVoiceLabel,
        disabled: unavailableLibraryVoice,
      })
    }
    for (const item of selectableMyCloned) {
      const status = voiceStatusLabel(item, t)
      const privacy = item.visibility === 'private' ? t('Private') : ''
      const suffix = [status, privacy].filter(Boolean).join(' · ')
      items.push({
        value: item.voice_id,
        label: suffix ? `${item.name} · ${suffix}` : item.name,
        disabled: isUnusableVoice(item),
      })
    }
    for (const item of selectablePresets) {
      let badge = ''
      if (item.verification_required) {
        badge = t('Needs verification')
      } else if (item.official) {
        badge = t('Official')
      }
      items.push({
        value: item.voice_id,
        label: badge ? `${item.name} · ${badge}` : item.name,
      })
    }
    for (const item of selectableSharedCloned) {
      const status = voiceStatusLabel(item, t)
      items.push({
        value: item.voice_id,
        label: status ? `${item.name} · ${status}` : item.name,
        disabled: isUnusableVoice(item),
      })
    }
    // Keep a label for a voice that is no longer in the catalog (for example
    // while the catalog request is failing) instead of falling back to the id.
    if (
      config.voiceId &&
      !items.some((item) => item.value === config.voiceId)
    ) {
      items.push({
        value: config.voiceId,
        // A bare upstream id ("xZh7yav…") tells a beginner nothing. Say that
        // the saved voice is not in this list and that picking again fixes it.
        label: voiceProviderMismatch
          ? t('{{name}} · select a matching provider first', {
              name: currentVoice?.name ?? config.voiceId,
            })
          : (currentVoice?.name ??
            (isCatalogLoading
              ? t('Loading voices…')
              : t('Saved voice not in this list · pick another'))),
        disabled: voiceProviderMismatch,
      })
    }
    return items
  }, [
    config.voiceId,
    currentVoice?.name,
    isCatalogLoading,
    selectableMyCloned,
    selectablePresets,
    selectableSharedCloned,
    selectedLibraryVoice,
    showLibraryVoice,
    libraryVoiceLabel,
    unavailableLibraryVoice,
    voiceProviderMismatch,
    t,
  ])
  // 通过 API 合成时 voice 要填这个 ID，放到卡片上方便用户直接复制。
  const copyVoiceId = async (voiceId: string) => {
    try {
      await navigator.clipboard.writeText(voiceId)
      toast.success(t('Voice ID copied'))
    } catch {
      toast.error(t('Could not copy the voice ID'))
    }
  }

  const modelGroups = useMemo(
    () =>
      selectedProvider
        ? groupVoiceModels(models, selectedProvider)
        : groupVoiceModels(models),
    [models, selectedProvider]
  )
  const displayModelGroups = useMemo(() => {
    if (!config.model || models.some((model) => model.value === config.model)) {
      return modelGroups
    }
    const savedModelProvider = getVoiceProviderForModel(config.model)
    if (selectedProvider && savedModelProvider !== selectedProvider) {
      return modelGroups
    }
    return [
      ...modelGroups,
      {
        tier: 'other' as const,
        items: [
          {
            value: config.model,
            label: t('Saved model unavailable: {{model}}', {
              model: config.model,
            }),
            description: t('Choose an available model to generate speech.'),
            tier: 'other' as const,
          },
        ],
      },
    ]
  }, [config.model, modelGroups, models, selectedProvider, t])
  const providerItems = useMemo(
    () =>
      VOICE_PROVIDER_OPTIONS.filter((item) =>
        voice.providers.includes(item.value)
      ),
    [voice.providers]
  )
  const changeProvider = (provider: VoiceProvider) => {
    voice.selectProvider(provider)
  }
  const modelItems = useMemo(
    () =>
      displayModelGroups.flatMap((group) =>
        group.items.map((item) => ({ value: item.value, label: item.label }))
      ),
    [displayModelGroups]
  )
  const tierLabels: Record<VoiceModelTier, string> = {
    recommended: t('Recommended'),
    standard: t('Standard quality'),
    value: t('Value'),
    compat: t('OpenAI compatible'),
    other: t('Other'),
    preview: t('Preview'),
  }
  const groupItems = useMemo(
    () => groups.map((item) => ({ value: item.value, label: item.label })),
    [groups]
  )

  const handleDelete = async () => {
    if (!pendingDelete) return
    setIsDeleting(true)
    const ok = await removeVoice(pendingDelete.voice_id)
    setIsDeleting(false)
    if (ok) setPendingDelete(null)
  }

  const handleRestore = async (voiceId: string) => {
    setRestoringVoiceId(voiceId)
    await restoreVoice(voiceId)
    setRestoringVoiceId(null)
  }

  const openRename = (item: VoiceOption) => {
    setRenameDraft(item.name)
    setLabelLanguage(item.labels?.language ?? '')
    setLabelGender(item.labels?.gender ?? '')
    setLabelAccent(item.labels?.accent ?? '')
    setRenameTarget(item)
  }

  const handleRename = async () => {
    if (!renameTarget) return
    const name = renameDraft.trim()
    if (!name) return
    const current = renameTarget.labels ?? {}
    const labels = {
      language_tag: labelLanguage,
      gender: labelGender,
      accent: labelAccent,
    }
    const labelsChanged =
      labelLanguage !== (current.language ?? '') ||
      labelGender !== (current.gender ?? '') ||
      labelAccent !== (current.accent ?? '')
    if (name === renameTarget.name && !labelsChanged) return
    setIsRenaming(true)
    const ok = await renameVoice(renameTarget.voice_id, name, labels)
    setIsRenaming(false)
    if (ok) setRenameTarget(null)
  }

  const handleStow = async () => {
    if (!pendingStow) return
    setIsStowing(true)
    const ok = await stowVoice(pendingStow.voice_id)
    setIsStowing(false)
    if (ok) setPendingStow(null)
  }

  // Insert a delivery tag where the cursor is, so the user never has to type
  // brackets or remember which words the engine understands.
  const insertEmotionTag = (tag: string) => {
    const insertion = `[${tag}]`
    const element = textRef.current
    const start = element?.selectionStart ?? text.length
    const end = element?.selectionEnd ?? text.length
    const next = (text.slice(0, start) + insertion + text.slice(end)).slice(
      0,
      10000
    )
    setText(next)
    requestAnimationFrame(() => {
      if (!element) return
      element.focus()
      const caret = Math.min(start + insertion.length, next.length)
      element.setSelectionRange(caret, caret)
    })
  }
  const showEmotionTags =
    group === OFFICIAL_VOICE_GROUP &&
    modelSupportsOfficialTags(config.model) &&
    selectedVoiceIsOfficial
  // Segmenting only matters for text longer than one clip; a beginner typing a
  // line of dialogue should not have to read about it.
  const showSegmentControls =
    text.length > Math.min(...SEGMENT_CHAR_OPTIONS) ||
    segments.length > 1 ||
    config.segmentationMode === 'line'

  // 公开要先确认声音授权；改回私有不用确认。
  const toggleVisibility = (item: VoiceOption) => {
    if (item.visibility === 'private') {
      setPendingPublic(item)
      return
    }
    void setVoiceVisibility(item.voice_id, 'private')
  }

  return (
    <div className='mx-auto flex min-h-0 w-full max-w-7xl flex-1 flex-col gap-4 overflow-y-auto px-3 py-4 sm:gap-5 sm:px-4 sm:py-6 md:px-8'>
      <div className='space-y-1'>
        <h2 className='flex items-center gap-2 text-lg font-semibold'>
          <Volume2 className='size-5' />
          {t('Voice studio')}
        </h2>
        <p className='text-muted-foreground text-sm'>
          {t(
            'Turn text into speech with a preset voice, or clone your own voice from a short recording.'
          )}
        </p>
        <p className='text-muted-foreground text-xs'>
          {t(
            '① Pick a voice · ② Type your text · ③ Click Generate speech. Then download the MP3 or share a link.'
          )}
        </p>
      </div>

      {models.length === 0 ? (
        <div className='text-muted-foreground flex flex-col items-center gap-3 rounded-xl border border-dashed p-8 text-center text-sm'>
          <span>{t('No speech model is available in this group yet.')}</span>
          {/* The toolbar that holds the group picker is hidden while the list
              is empty, so offer the same switch here instead of a dead end. */}
          {groups.length > 1 ? (
            <Select
              items={groupItems}
              value={group}
              onValueChange={(value) => value && onGroupChange(value)}
            >
              <SelectTrigger size='sm' className='w-40'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {groups.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
        </div>
      ) : (
        /* Keep the literal `p-4` class: berry-cream.css keys its frame
           styling off `.rounded-2xl.border.p-4`, so replacing it with a
           responsive variant silently drops the theme card. */
        <div className='bg-background/95 rounded-2xl border p-4 shadow-[0_18px_60px_-32px_rgba(0,0,0,0.45)] max-sm:p-3'>
          <Textarea
            ref={textRef}
            className='min-h-48 resize-none border-0 bg-transparent px-1 text-base shadow-none focus-visible:ring-0 md:min-h-60 md:text-base'
            maxLength={10000}
            placeholder={t('Enter the text you want to hear...')}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />

          {showEmotionTags ? (
            <div className='mt-2 flex flex-wrap items-center gap-1.5 text-xs'>
              <span className='text-muted-foreground w-full sm:w-auto'>
                {t('Add emotion (click to insert):')}
              </span>
              {EMOTION_TAGS.map((tag) => (
                <button
                  key={tag}
                  type='button'
                  className='hover:bg-muted rounded-full border px-2.5 py-0.5 transition-colors'
                  onClick={() => insertEmotionTag(tag)}
                >
                  [{tag}]
                </button>
              ))}
            </div>
          ) : null}

          {showSegmentControls ? (
            <div className='mt-2 flex flex-wrap items-center gap-2 text-xs'>
              <span className='text-muted-foreground w-full sm:w-auto'>
                {t('Long text segments')}
              </span>
              <Select
                items={segmentCharItems}
                value={String(config.segmentChars)}
                onValueChange={(value) => {
                  const parsed = Number(value)
                  if (Number.isFinite(parsed)) {
                    updateConfig('segmentChars', parsed)
                  }
                }}
              >
                <SelectTrigger
                  size='sm'
                  className='min-w-0 flex-1 sm:w-32 sm:flex-none'
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SEGMENT_CHAR_OPTIONS.map((value) => (
                    <SelectItem key={value} value={String(value)}>
                      {t('{{value}} characters', {
                        value: value.toLocaleString(),
                      })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                items={segmentationModeItems}
                value={config.segmentationMode}
                onValueChange={(value) => {
                  if (value && isSpeechSegmentationMode(value)) {
                    updateConfig('segmentationMode', value)
                  }
                }}
              >
                <SelectTrigger
                  size='sm'
                  className='min-w-0 flex-1 sm:w-40 sm:flex-none'
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {segmentationModeItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <span className='text-muted-foreground tabular-nums'>
                {t('Segments')}: {segments.length}
              </span>
              {segments.length > 1 ? (
                <span className='text-muted-foreground'>
                  {t('Each segment becomes a separate audio clip.')}
                </span>
              ) : null}
            </div>
          ) : null}

          <div className='mt-3 flex flex-wrap items-center gap-2 border-t pt-3'>
            {groups.length > 1 && (
              <Select
                items={groupItems}
                value={group}
                onValueChange={(value) => value && onGroupChange(value)}
              >
                <SelectTrigger
                  size='sm'
                  className='min-w-0 flex-1 sm:w-28 sm:flex-none'
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {groups.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}

            {providerItems.length > 0 ? (
              <Select
                disabled={providerItems.length < 2}
                items={providerItems}
                value={selectedProvider}
                onValueChange={(value) => {
                  const next = providerItems.find(
                    (item) => item.value === value
                  )
                  if (next) changeProvider(next.value)
                }}
              >
                <SelectTrigger
                  aria-label={t('Speech provider')}
                  size='sm'
                  className='min-w-0 flex-1 sm:w-32 sm:flex-none'
                >
                  <SelectValue placeholder={t('Provider')} />
                </SelectTrigger>
                <SelectContent>
                  {providerItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}

            <Select
              items={modelItems}
              value={config.model}
              onValueChange={(value) => value && updateConfig('model', value)}
            >
              <SelectTrigger size='sm' className='w-full sm:w-60'>
                <SelectValue placeholder={t('Speech model')} />
              </SelectTrigger>
              <SelectContent className='min-w-80'>
                {displayModelGroups.map((group) => (
                  <SelectGroup key={group.tier}>
                    <SelectLabel>{tierLabels[group.tier]}</SelectLabel>
                    {group.items.map((item) => (
                      <SelectItem
                        className='items-start py-2'
                        disabled={
                          !models.some((model) => model.value === item.value)
                        }
                        key={item.value}
                        value={item.value}
                      >
                        <span className='flex min-w-0 flex-col gap-0.5 whitespace-normal'>
                          <span className='text-sm font-medium'>
                            {item.label}
                          </span>
                          {item.description ? (
                            <span className='text-muted-foreground text-xs leading-snug font-normal'>
                              {t(item.description)}
                            </span>
                          ) : null}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ))}
              </SelectContent>
            </Select>

            <Select
              items={voiceItems}
              value={config.voiceId}
              onValueChange={(value) => {
                if (!value) return
                updateConfig('voiceId', value)
                // A voice may carry the take its owner approved; selecting it
                // must play that take, not the panel defaults.
                const pinned = catalog.voices.find(
                  (item) => item.voice_id === value
                )?.default_settings
                if (!pinned) return
                const patch: {
                  stability?: number
                  similarityBoost?: number
                } = {}
                if (typeof pinned.stability === 'number') {
                  patch.stability = pinned.stability
                }
                if (typeof pinned.similarity_boost === 'number') {
                  patch.similarityBoost = pinned.similarity_boost
                }
                if (Object.keys(patch).length > 0) updateSettings(patch)
              }}
            >
              <SelectTrigger size='sm' className='w-full sm:w-72'>
                <SelectValue placeholder={t('Voice')} />
              </SelectTrigger>
              <SelectContent>
                {selectedLibraryVoice && showLibraryVoice ? (
                  <SelectGroup>
                    <SelectLabel>{t('From library')}</SelectLabel>
                    <SelectItem
                      value={selectedLibraryVoice.voice_id}
                      disabled={unavailableLibraryVoice}
                    >
                      {libraryVoiceLabel}
                    </SelectItem>
                  </SelectGroup>
                ) : null}
                {selectableMyCloned.length > 0 && (
                  <SelectGroup>
                    <SelectLabel>{t('My cloned voices')}</SelectLabel>
                    {selectableMyCloned.map((item) => (
                      <SelectItem
                        key={item.voice_id}
                        value={item.voice_id}
                        disabled={isUnusableVoice(item)}
                      >
                        {item.name}
                        {voiceStatusLabel(item, t)
                          ? ` · ${voiceStatusLabel(item, t)}`
                          : ''}
                        {item.visibility === 'private'
                          ? ` · ${t('Private')}`
                          : ''}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                )}
                {presetSections.map(({ section, items }) => (
                  <SelectGroup key={section}>
                    <SelectLabel>
                      {t(PRESET_SECTION_LABELS[section])}
                    </SelectLabel>
                    {items.map((item) => (
                      <SelectItem key={item.voice_id} value={item.voice_id}>
                        {item.official
                          ? `${item.name} · ${t('Official')}`
                          : item.name}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ))}
                {selectableSharedCloned.length > 0 && (
                  <SelectGroup>
                    <SelectLabel>{t('Cloned voices')}</SelectLabel>
                    {selectableSharedCloned.map((item) => (
                      <SelectItem
                        key={item.voice_id}
                        value={item.voice_id}
                        disabled={isUnusableVoice(item)}
                      >
                        {item.name}
                        {voiceStatusLabel(item, t)
                          ? ` · ${voiceStatusLabel(item, t)}`
                          : ''}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                )}
              </SelectContent>
            </Select>

            <Button
              size='sm'
              variant='outline'
              onClick={() => {
                // Same silent-dead-button trap as the clone entry: heal a
                // stale saved model before opening the library.
                if (!modelAvailable && firstAvailableModel) {
                  updateConfig('model', firstAvailableModel)
                }
                setLibraryOpen(true)
              }}
            >
              <LibraryBig className='size-4' />
              {t('Browse library')}
            </Button>

            {promotableVoice ? (
              <Button
                size='sm'
                variant='outline'
                onClick={() => setPromoteOpen(true)}
                disabled={promoting}
              >
                {promoting ? (
                  <Loader2 className='size-4 animate-spin' />
                ) : (
                  <Cloud className='size-4' />
                )}
                {t('Move to official')}
              </Button>
            ) : null}

            {isCatalogLoading && (
              <Loader2 className='text-muted-foreground size-4 animate-spin' />
            )}

            <span className='text-muted-foreground ml-auto text-xs tabular-nums'>
              {text.length.toLocaleString()} / 10,000
            </span>

            {speakingKey ? (
              <Button size='sm' variant='outline' onClick={stopAudio}>
                <Square className='size-4' />
                {t('Stop')}
              </Button>
            ) : null}

            {batchProgress ? (
              <span className='text-muted-foreground text-xs tabular-nums'>
                {t('Generating segment {{done}} / {{total}}', batchProgress)}
              </span>
            ) : null}

            {batchProgress ? (
              <Button size='sm' variant='outline' onClick={cancelBatch}>
                <Square className='size-4' />
                {t('Cancel batch')}
              </Button>
            ) : null}

            <Button
              size='sm'
              disabled={!canGenerate}
              className='w-full sm:w-auto'
              onClick={() => {
                if (segments.length > 1) void generateBatch(segments)
                else void generate(text)
              }}
            >
              {isGenerating ? (
                <Loader2 className='size-4 animate-spin' />
              ) : (
                <Play className='size-4' />
              )}
              {segments.length > 1
                ? t('Generate all segments ({{count}})', {
                    count: segments.length,
                  })
                : t('Generate speech')}
            </Button>
          </div>

          {!voice.modelAvailable && config.model ? (
            <p role='status' className='text-destructive mt-2 text-sm'>
              {t('Saved model unavailable: {{model}}', {
                model: config.model,
              })}
            </p>
          ) : null}
          {voice.providerMismatch ? (
            <p role='status' className='text-destructive mt-2 text-sm'>
              {t(
                'The selected voice belongs to {{voiceProvider}}, but the selected model uses {{modelProvider}}. Choose a matching voice to continue.',
                {
                  voiceProvider:
                    VOICE_PROVIDER_OPTIONS.find(
                      (item) => item.value === selectedVoiceProvider
                    )?.label ?? t('unknown provider'),
                  modelProvider:
                    VOICE_PROVIDER_OPTIONS.find(
                      (item) => item.value === selectedProvider
                    )?.label ?? t('unknown provider'),
                }
              )}
            </p>
          ) : null}

          {!hasVoices && !isCatalogLoading ? (
            <div className='text-muted-foreground mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-dashed px-3 py-2 text-xs'>
              {t('No voices available for this model.')}
              <Button
                className='h-6 px-2'
                size='sm'
                variant='ghost'
                onClick={() => void reloadCatalog()}
              >
                {t('Retry')}
              </Button>
            </div>
          ) : null}

          <div className='mt-3 rounded-xl border'>
            <button
              className='flex min-h-10 w-full items-center gap-2 px-3 py-2 text-left text-sm font-medium sm:min-h-0'
              type='button'
              onClick={() => setSettingsOpen((open) => !open)}
            >
              <SlidersHorizontal className='size-4' />
              {t('Voice tuning')}
              <ChevronDown
                className={cn(
                  'ml-auto size-4 transition-transform',
                  settingsOpen && 'rotate-180'
                )}
              />
            </button>
            {settingsOpen ? (
              <div className='space-y-4 border-t px-3 py-3'>
                <div className='flex flex-wrap items-center justify-between gap-2'>
                  <div>
                    <p className='text-xs font-medium'>{t('Speech scope')}</p>
                    <p className='text-muted-foreground text-[11px]'>
                      {t('Applies to chat read-aloud only.')}
                    </p>
                  </div>
                  <Select
                    items={speechFilterItems}
                    value={config.speechFilter}
                    onValueChange={(value) => {
                      if (value && isSpeechFilter(value)) {
                        updateConfig('speechFilter', value)
                      }
                    }}
                  >
                    <SelectTrigger size='sm' className='w-44'>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {speechFilterItems.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-3'>
                  {usesMiniMaxSettings || usesCapCutSettings ? (
                    <>
                      <TuningSlider
                        format={(value) => `${value.toFixed(2)}x`}
                        label={t('Speed')}
                        max={speedRange.max}
                        min={speedRange.min}
                        step={0.05}
                        value={supportedSpeed}
                        onChange={(value) => updateSettings({ speed: value })}
                      />
                      <TuningSlider
                        format={(value) =>
                          value > 0 ? `+${value}` : `${value}`
                        }
                        label={t('Pitch')}
                        max={12}
                        min={-12}
                        step={1}
                        value={tuning.pitch}
                        onChange={(value) => updateSettings({ pitch: value })}
                      />
                      {usesMiniMaxSettings ? (
                        <TuningSlider
                          format={(value) => `${value.toFixed(2)}x`}
                          label={t('Volume')}
                          max={2}
                          min={0.1}
                          step={0.05}
                          value={tuning.vol}
                          onChange={(value) => updateSettings({ vol: value })}
                        />
                      ) : null}
                    </>
                  ) : (
                    <>
                      <TuningSlider
                        format={(value) => `${Math.round(value * 100)}%`}
                        label={t('Stability')}
                        max={1}
                        min={0}
                        step={0.05}
                        value={tuning.stability}
                        onChange={(value) =>
                          updateSettings({ stability: value })
                        }
                      />
                      <TuningSlider
                        format={(value) => `${Math.round(value * 100)}%`}
                        label={t('Similarity')}
                        max={1}
                        min={0}
                        step={0.05}
                        value={tuning.similarityBoost}
                        onChange={(value) =>
                          updateSettings({ similarityBoost: value })
                        }
                      />
                      <TuningSlider
                        disabled={!caps.style}
                        format={(value) => `${Math.round(value * 100)}%`}
                        label={t('Style')}
                        max={1}
                        min={0}
                        step={0.05}
                        value={tuning.style}
                        onChange={(value) => updateSettings({ style: value })}
                      />
                      <TuningSlider
                        disabled={!caps.speed}
                        format={(value) => `${value.toFixed(2)}x`}
                        label={t('Speed')}
                        max={1.2}
                        min={0.7}
                        step={0.05}
                        value={tuning.speed}
                        onChange={(value) => updateSettings({ speed: value })}
                      />
                      <div className='space-y-1.5'>
                        <div className='flex items-center justify-between text-xs'>
                          <span className='font-medium'>
                            {t('Speaker boost')}
                          </span>
                          <Switch
                            checked={tuning.useSpeakerBoost}
                            size='sm'
                            onCheckedChange={(checked) =>
                              updateSettings({ useSpeakerBoost: checked })
                            }
                          />
                        </div>
                      </div>
                      {selectedVoiceIsOfficial ? (
                        <TuningSlider
                          format={(value) => `${Math.round(value * 100)}%`}
                          label={t('Clone strength')}
                          max={1}
                          min={0}
                          step={0.05}
                          value={tuning.cloneStrength ?? 0.5}
                          onChange={(value) =>
                            updateSettings({ cloneStrength: value })
                          }
                        />
                      ) : null}
                    </>
                  )}
                </div>
                <p className='text-muted-foreground text-xs'>
                  {tuningNote}
                  {supportedSpeed === tuning.speed
                    ? ''
                    : ` ${t('The saved speed will be clamped for this provider.')}`}
                  {officialVoiceNames.length > 0
                    ? ` ${t('Voices marked “Official” accept square-bracket tags such as [whispers] and [laughs].')}`
                    : ''}
                  {selectedVoiceIsOfficial
                    ? ` ${t('Clone strength only affects professional voice clones on eleven-v4.')}`
                    : ''}
                  {group === OFFICIAL_VOICE_GROUP && !selectedVoiceIsOfficial
                    ? ` ${t('This group only synthesizes official voices, so the current voice will be refused. Switch the group above, or pick a voice marked “Official”.')}`
                    : ''}
                </p>
                <PronunciationEditor
                  rules={config.pronunciations}
                  onChange={(rules) => updateConfig('pronunciations', rules)}
                />
                {group === OFFICIAL_VOICE_GROUP &&
                !usesMiniMaxSettings &&
                !usesCapCutSettings ? (
                  <AudioEffectsSection
                    value={config.audioEffects}
                    onChange={(next) => updateConfig('audioEffects', next)}
                  />
                ) : null}
                {group === OFFICIAL_VOICE_GROUP ? (
                  <OfficialDictionaryPicker
                    model={config.model}
                    group={group}
                    value={config.officialDictionaryId}
                    onChange={(dictId) =>
                      updateConfig('officialDictionaryId', dictId)
                    }
                  />
                ) : null}
                <div className='flex justify-end'>
                  <Button
                    size='sm'
                    variant='ghost'
                    onClick={() =>
                      updateSettings({
                        stability: 0.5,
                        similarityBoost: 0.75,
                        style: 0,
                        useSpeakerBoost: true,
                        speed: 1,
                        pitch: 0,
                        vol: 1,
                        cloneStrength: undefined,
                      })
                    }
                  >
                    {t('Reset')}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>

          {currentVoice?.labels?.language ? (
            <p className='text-muted-foreground mt-2 text-xs'>
              {t('Voice language')}: {currentVoice.labels.language}
              {currentVoice.labels.gender
                ? ` · ${currentVoice.labels.gender}`
                : ''}
            </p>
          ) : null}
        </div>
      )}

      {latest ? (
        <div className='bg-muted/20 rounded-2xl border p-4'>
          <div className='mb-2 flex flex-wrap items-center justify-between gap-2'>
            <p className='truncate text-sm font-medium'>
              {latest.voiceName}
              {latest.segmentIndex
                ? ` · ${latest.segmentIndex}/${latest.segmentTotal}`
                : ''}
            </p>
            <div className='flex flex-wrap items-center justify-end gap-1'>
              <Button
                size='sm'
                variant='outline'
                onClick={() => void downloadGeneration(latest)}
              >
                <Download className='size-4' />
                {t('Download MP3')}
              </Button>
              <Button
                size='icon'
                variant='ghost'
                aria-label={t('Copy share link')}
                disabled={!latest.id}
                onClick={() => void shareGeneration(latest)}
              >
                <Share2 className='size-4' />
              </Button>
              {latest.shareToken ? (
                <Button
                  size='icon'
                  variant='ghost'
                  aria-label={t('Stop sharing')}
                  onClick={() => void unshareGeneration(latest)}
                >
                  <Link2Off className='size-4' />
                </Button>
              ) : null}
              <Button
                size='icon'
                variant='ghost'
                aria-label={t('Play')}
                onClick={() => void playGeneration(latest)}
              >
                <GenerationPlayIcon
                  loading={loadingGenerationKey === latest.key}
                  speaking={speakingKey === latest.key}
                />
              </Button>
              <Button
                size='icon'
                variant='ghost'
                aria-label={t('Delete')}
                onClick={() => setPendingGeneration(latest)}
              >
                <Trash2 className='size-4' />
              </Button>
            </div>
          </div>
          <p className='text-muted-foreground mb-2 line-clamp-2 text-sm'>
            {latest.text}
          </p>
          {latest.url ? (
            /* `metadata` keeps a phone from pulling the whole clip before the
               user asks to hear it. */
            <audio
              className='w-full'
              controls
              preload='metadata'
              src={latest.url}
            />
          ) : (
            <Button
              size='sm'
              variant='outline'
              onClick={() => void playGeneration(latest)}
            >
              {loadingGenerationKey === latest.key ? (
                <Loader2 className='size-4 animate-spin' />
              ) : (
                <Play className='size-4' />
              )}
              {t('Load audio')}
            </Button>
          )}
        </div>
      ) : null}

      {generations.length > 1 ? (
        <div className='space-y-2'>
          <div className='flex flex-wrap items-center gap-2'>
            <Cloud className='text-muted-foreground size-4' />
            <p className='text-sm font-medium'>{t('History')}</p>
            {isHistoryLoading ? (
              <Loader2 className='text-muted-foreground size-3 animate-spin' />
            ) : null}
            <div className='ms-auto flex flex-wrap items-center justify-end gap-1'>
              {historySelectMode ? (
                <>
                  <span className='text-muted-foreground text-xs'>
                    {t('{{count}} selected', {
                      count: selectedHistoryClips.length,
                    })}
                  </span>
                  <Button
                    size='sm'
                    variant='ghost'
                    onClick={() => {
                      setSelectedHistoryKeys(
                        allHistorySelected
                          ? new Set()
                          : new Set(historyClips.map((item) => item.key))
                      )
                    }}
                  >
                    {allHistorySelected
                      ? t('Clear selection')
                      : t('Select all')}
                  </Button>
                  <Button
                    size='sm'
                    variant='destructive'
                    disabled={selectedHistoryClips.length === 0}
                    onClick={() => setPendingHistoryBatch(true)}
                  >
                    <Trash2 className='size-4' />
                    {t('Delete selected')}
                  </Button>
                  <Button
                    size='sm'
                    variant='ghost'
                    onClick={() => {
                      setHistorySelectMode(false)
                      setSelectedHistoryKeys(new Set())
                    }}
                  >
                    {t('Cancel')}
                  </Button>
                </>
              ) : (
                <Button
                  size='sm'
                  variant='ghost'
                  onClick={() => setHistorySelectMode(true)}
                >
                  <ListChecks className='size-4' />
                  {t('Select')}
                </Button>
              )}
            </div>
          </div>
          <p className='text-muted-foreground text-xs'>
            {t('Saved clips stay here across devices. Share one with a link.')}
          </p>
          <div className='space-y-1'>
            {historyClips.map((item) => {
              const selected = selectedHistoryKeys.has(item.key)
              const toggleSelected = () => {
                setSelectedHistoryKeys((current) => {
                  const next = new Set(current)
                  if (next.has(item.key)) next.delete(item.key)
                  else next.add(item.key)
                  return next
                })
              }
              return (
                <div
                  className={cn(
                    'flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2',
                    historySelectMode ? 'cursor-pointer' : 'hover:bg-muted/40',
                    historySelectMode && selected
                      ? 'border-primary bg-primary/5'
                      : ''
                  )}
                  key={item.key}
                  onClick={historySelectMode ? toggleSelected : undefined}
                >
                  {historySelectMode ? (
                    <Checkbox
                      checked={selected}
                      aria-label={t('Select clip')}
                      onClick={(event) => event.stopPropagation()}
                      onCheckedChange={() => toggleSelected()}
                    />
                  ) : (
                    <Button
                      size='icon'
                      variant='ghost'
                      className='size-7 shrink-0'
                      aria-label={t('Play')}
                      onClick={() => void playGeneration(item)}
                    >
                      <GenerationPlayIcon
                        loading={loadingGenerationKey === item.key}
                        speaking={speakingKey === item.key}
                      />
                    </Button>
                  )}
                  <div className='min-w-0 flex-1'>
                    <p className='truncate text-sm'>{item.text}</p>
                    <p className='text-muted-foreground text-xs'>
                      {item.voiceName}
                      {item.segmentIndex
                        ? ` · ${item.segmentIndex}/${item.segmentTotal}`
                        : ''}
                      {item.createdAt
                        ? ` · ${new Date(item.createdAt).toLocaleString(
                            intlLocale,
                            { dateStyle: 'short', timeStyle: 'short' }
                          )}`
                        : ''}
                    </p>
                  </div>
                  {/* Five 40px touch targets would leave no room for the clip
                    text on a phone, so they take their own right-aligned row
                    below `sm` and collapse back into the row above it. */}
                  {historySelectMode ? null : (
                    <div className='flex w-full items-center justify-end gap-1 sm:contents'>
                      <Button
                        size='icon'
                        variant='ghost'
                        className='size-7 shrink-0'
                        aria-label={t('Download')}
                        onClick={() => void downloadGeneration(item)}
                      >
                        <Download className='size-4' />
                      </Button>
                      <Button
                        size='icon'
                        variant='ghost'
                        className='size-7 shrink-0'
                        aria-label={t('Copy share link')}
                        disabled={!item.id}
                        onClick={() => void shareGeneration(item)}
                      >
                        <Share2 className='size-4' />
                      </Button>
                      {item.shareToken ? (
                        <Button
                          size='icon'
                          variant='ghost'
                          className='size-7 shrink-0'
                          aria-label={t('Stop sharing')}
                          onClick={() => void unshareGeneration(item)}
                        >
                          <Link2Off className='size-4' />
                        </Button>
                      ) : null}
                      <Button
                        size='icon'
                        variant='ghost'
                        className='size-7 shrink-0'
                        aria-label={t('Delete')}
                        onClick={() => setPendingGeneration(item)}
                      >
                        <Trash2 className='size-4' />
                      </Button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      ) : null}

      {!latest && !isHistoryLoading ? (
        <div className='text-muted-foreground rounded-2xl border border-dashed p-6 text-center text-sm'>
          <Cloud className='mx-auto mb-2 size-5' />
          {t('No saved clips yet. Generate speech to start your history.')}
        </div>
      ) : null}

      <div className='space-y-3'>
        <div className='flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between'>
          <div>
            <p className='text-sm font-medium'>{t('Custom voices')}</p>
            <p className='text-muted-foreground text-xs'>
              {t(
                'Public clones are shared with every user of this site; private clones are only visible to you. Both are billed like preset voices.'
              )}
            </p>
          </div>
          <div className='flex flex-col items-stretch gap-1 sm:items-end'>
            <div className='flex flex-col gap-1 sm:flex-row sm:justify-end'>
              <Button
                size='sm'
                variant='outline'
                className='w-full sm:w-auto'
                onClick={() => setDesignOpen(true)}
              >
                <Sparkles className='size-4' />
                {t('Describe a voice')}
              </Button>
              <Button
                size='sm'
                variant='outline'
                className='w-full sm:w-auto'
                onClick={openCloneDialog}
              >
                <Plus className='size-4' />
                {t('Clone a voice')}
              </Button>
            </div>
            <span className='text-muted-foreground text-xs sm:text-right'>
              {canCloneVoice
                ? t(
                    'Upload a recording, generate from a description, or remix a voice you own.'
                  )
                : t('No speech model is available for this account yet.')}
            </span>
          </div>
        </div>

        {catalog.cloned_error ? (
          <p className='text-muted-foreground rounded-lg border border-dashed p-3 text-xs'>
            {t('Cloned voices are temporarily unavailable:')}{' '}
            {catalog.cloned_error}
          </p>
        ) : null}

        {cloned.length === 0 ? (
          <button
            type='button'
            onClick={openCloneDialog}
            className='text-muted-foreground hover:border-foreground/30 hover:text-foreground w-full rounded-xl border border-dashed p-6 text-center text-sm transition-colors'
          >
            <Mic className='mx-auto mb-2 size-5' />
            {t(
              'No custom voice yet. Upload a recording, or describe the voice you want.'
            )}
          </button>
        ) : (
          <div className='space-y-3'>
            {cloned.length > SHARED_VOICE_PREVIEW ? (
              <div className='relative'>
                <Search
                  className='text-muted-foreground pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2'
                  aria-hidden='true'
                />
                <Input
                  value={voiceQuery}
                  onChange={(event) => setVoiceQuery(event.target.value)}
                  placeholder={t(
                    'Search custom voices by name, language or gender'
                  )}
                  aria-label={t(
                    'Search custom voices by name, language or gender'
                  )}
                  className='px-9'
                />
                {voiceQuery ? (
                  <Button
                    size='icon'
                    variant='ghost'
                    className='absolute end-1 top-1/2 size-7 -translate-y-1/2'
                    aria-label={t('Clear search')}
                    onClick={() => setVoiceQuery('')}
                  >
                    <X className='size-4' />
                  </Button>
                ) : null}
              </div>
            ) : null}

            {customVoicesEmpty ? (
              <p className='text-muted-foreground rounded-lg border border-dashed p-3 text-xs'>
                {t('No custom voice matches your search.')}
              </p>
            ) : (
              <div className='space-y-3'>
                <div className='grid gap-2 sm:grid-cols-2 xl:grid-cols-3'>
                  {customVoiceGroups.map((voiceGroup) => (
                    <Fragment key={voiceGroup.key}>
                      <div className='col-span-full flex items-center gap-2 pt-1'>
                        <p className='text-muted-foreground text-xs font-medium'>
                          {voiceGroup.label}
                        </p>
                        <Badge variant='secondary'>
                          {voiceGroup.items.length}
                        </Badge>
                      </div>
                      {voiceGroup.items.map((item) => {
                        const status = voiceStatusLabel(item, t)
                        return (
                          <div
                            className='flex flex-wrap items-center gap-2 rounded-xl border p-3 sm:gap-3'
                            key={item.voice_id}
                          >
                            <div className='bg-muted flex size-9 shrink-0 items-center justify-center rounded-full'>
                              <Mic className='size-4' />
                            </div>
                            <div className='min-w-0 flex-1'>
                              <p className='flex items-center gap-1.5 text-sm font-medium'>
                                <span className='truncate'>{item.name}</span>
                                {isOfficialClone(item) ? (
                                  <span className='shrink-0 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300'>
                                    {t('Official')}
                                  </span>
                                ) : null}
                              </p>
                              <p className='text-muted-foreground truncate text-xs'>
                                {item.labels?.language || t('Unknown language')}
                                {item.labels?.gender
                                  ? ` · ${item.labels.gender}`
                                  : ''}
                                {item.labels?.accent
                                  ? ` · ${translateVoiceAccent(item.labels.accent, t)}`
                                  : ''}
                                {status ? ` · ${status}` : ''}
                                {item.owned_by_me
                                  ? ` · ${
                                      item.visibility === 'private'
                                        ? t('Private')
                                        : t('Public')
                                    }`
                                  : ''}
                              </p>
                              {item.status === 'processing' ? (
                                <p className='text-muted-foreground mt-1 text-xs'>
                                  {t(
                                    'Still processing. This usually takes a few minutes and carries on if you leave the page.'
                                  )}
                                </p>
                              ) : null}
                              {item.status === 'failed' ? (
                                <p className='text-destructive mt-1 text-xs'>
                                  {t(
                                    'This clone did not finish. Delete it and upload a cleaner recording: one speaker, no background noise, 30 seconds or more.'
                                  )}
                                </p>
                              ) : null}
                            </div>
                            {item.status === 'processing' ? (
                              <Loader2 className='text-muted-foreground size-4 animate-spin' />
                            ) : null}
                            {/* Same trade as the history rows: keep the name and its
                      labels readable and give the buttons their own line. */}
                            <div className='flex w-full items-center justify-end gap-1 sm:contents'>
                              {item.status === 'stowed' &&
                              (item.owned_by_me || item.can_delete) ? (
                                <Button
                                  size='sm'
                                  variant='outline'
                                  className='h-7 shrink-0 px-2'
                                  disabled={restoringVoiceId !== null}
                                  title={t(
                                    'Rebuild this voice from its saved recording. It takes about 10 seconds.'
                                  )}
                                  onClick={() =>
                                    void handleRestore(item.voice_id)
                                  }
                                >
                                  {restoringVoiceId === item.voice_id ? (
                                    <Loader2 className='size-4 animate-spin' />
                                  ) : null}
                                  {restoringVoiceId === item.voice_id
                                    ? t('Enabling...')
                                    : t('Enable')}
                                </Button>
                              ) : null}
                              {item.owned_by_me &&
                              isOfficialClone(item) &&
                              item.status === 'done' ? (
                                <>
                                  <Button
                                    size='icon'
                                    variant='ghost'
                                    className='size-7 shrink-0'
                                    aria-label={t('Rename')}
                                    title={t(
                                      'Change the name shown here. The recording stays the same.'
                                    )}
                                    onClick={() => openRename(item)}
                                  >
                                    <Pencil className='size-4' />
                                  </Button>
                                  {group === OFFICIAL_VOICE_GROUP ? (
                                    <Button
                                      size='icon'
                                      variant='ghost'
                                      className='size-7 shrink-0'
                                      aria-label={t('Remix this voice')}
                                      title={t(
                                        'Make a new voice from this one by describing the change.'
                                      )}
                                      onClick={() =>
                                        openRemixDialog(item.voice_id)
                                      }
                                    >
                                      <Sparkles className='size-4' />
                                    </Button>
                                  ) : null}
                                  <Button
                                    size='icon'
                                    variant='ghost'
                                    className='size-7 shrink-0'
                                    aria-label={t('Put away')}
                                    title={t(
                                      'Put away. It no longer uses a slot; click Enable to bring it back whenever you like.'
                                    )}
                                    onClick={() => setPendingStow(item)}
                                  >
                                    <Archive className='size-4' />
                                  </Button>
                                </>
                              ) : null}
                              <Button
                                size='icon'
                                variant='ghost'
                                className='size-7 shrink-0'
                                aria-label={t('Copy voice ID')}
                                title={t('Copy voice ID for API calls')}
                                onClick={() => void copyVoiceId(item.voice_id)}
                              >
                                <Copy className='size-4' />
                              </Button>
                              {item.owned_by_me ? (
                                <Button
                                  size='icon'
                                  variant='ghost'
                                  className='size-7 shrink-0'
                                  aria-label={
                                    item.visibility === 'private'
                                      ? t('Make public')
                                      : t('Make private')
                                  }
                                  title={
                                    item.visibility === 'private'
                                      ? t('Make public')
                                      : t('Make private')
                                  }
                                  onClick={() => toggleVisibility(item)}
                                >
                                  {item.visibility === 'private' ? (
                                    <Lock className='size-4' />
                                  ) : (
                                    <Globe className='size-4' />
                                  )}
                                </Button>
                              ) : null}
                              {item.can_delete ? (
                                <Button
                                  size='icon'
                                  variant='ghost'
                                  aria-label={t('Delete voice')}
                                  onClick={() => setPendingDelete(item)}
                                >
                                  <Trash2 className='size-4' />
                                </Button>
                              ) : null}
                            </div>
                          </div>
                        )
                      })}
                    </Fragment>
                  ))}
                </div>
                {!normalizedVoiceQuery &&
                filteredSharedCloned.length > SHARED_VOICE_PREVIEW ? (
                  <Button
                    size='sm'
                    variant='outline'
                    className='w-full'
                    aria-expanded={sharedVoicesExpanded}
                    onClick={() => setSharedVoicesExpanded((open) => !open)}
                  >
                    {sharedVoicesExpanded ? (
                      <ChevronUp className='size-4' />
                    ) : (
                      <ChevronDown className='size-4' />
                    )}
                    {sharedVoicesExpanded
                      ? t('Show fewer shared voices')
                      : t('Show all {{count}} shared voices', {
                          count: filteredSharedCloned.length,
                        })}
                  </Button>
                ) : null}
              </div>
            )}
          </div>
        )}
      </div>

      <VoiceCloneDialog
        open={cloneOpen}
        model={config.model}
        group={group}
        onSwitchGroup={onGroupChange}
        onOpenChange={setCloneOpen}
        onClone={cloneVoice}
        onCloneOfficial={cloneOfficialVoice}
      />

      <VoiceDesignDialog
        open={designOpen}
        model={config.model}
        group={group}
        voices={remixableVoices}
        remixVoiceId={remixVoiceId}
        onSwitchGroup={onGroupChange}
        onOpenChange={(next) => {
          setDesignOpen(next)
          if (!next) setRemixVoiceId('')
        }}
        onSaved={adoptDesignVoice}
      />

      <ConfirmDialog
        open={promoteOpen}
        onOpenChange={setPromoteOpen}
        title={t('Move this voice to the official account?')}
        desc={[
          t(
            'It speaks a sample itself, then a new official clone is built from it, so you do not need to record again.'
          ),
          promoteQuotaLine,
          t(
            'The sound is close but not identical to the original, because it is cloned from a recording of this voice.'
          ),
        ]
          .filter(Boolean)
          .join(' ')}
        confirmText={t('Move it')}
        isLoading={promoting}
        handleConfirm={confirmPromote}
      />

      <VoiceLibraryDialog
        group={group}
        model={config.model}
        provider={selectedProvider}
        catalogVoices={catalog.voices}
        open={libraryOpen}
        onOpenChange={setLibraryOpen}
        onSelect={(voice) => {
          // Both routes mirror the same catalog, so a premade or shared library
          // official voice works in either group; only the square-bracket tags
          // differ. A clone on our official account is different: the
          // third-party upstream has never seen it. Say that once instead of
          // letting the selection stick and failing later.
          if (isOfficialVoice(voice) && group === THIRD_PARTY_VOICE_GROUP) {
            toast.info(
              t(
                '「语音-第三方」分组可以用官网的官方音色，但 [标签] 不生效；自己克隆在官方账号上的音色（含一句话生成的）只能切到「语音-官方」再用'
              )
            )
          }
          selectLibraryVoice(voice)
        }}
      />

      <ConfirmDialog
        open={pendingGeneration !== null}
        onOpenChange={(open) => {
          if (!open) setPendingGeneration(null)
        }}
        title={t('Delete this voice clip?')}
        desc={t(
          'The audio is removed from your history. Shared links stop working.'
        )}
        destructive
        confirmText={t('Delete')}
        isLoading={false}
        handleConfirm={() => {
          const target = pendingGeneration
          setPendingGeneration(null)
          if (target) void deleteGeneration(target)
        }}
      />

      <ConfirmDialog
        open={pendingHistoryBatch}
        onOpenChange={setPendingHistoryBatch}
        title={t('Delete {{count}} clips?', {
          count: selectedHistoryClips.length,
        })}
        desc={t(
          'The audio is removed from your history. Shared links stop working.'
        )}
        destructive
        confirmText={t('Delete')}
        isLoading={isDeletingBatch}
        handleConfirm={() => {
          const targets = selectedHistoryClips
          setIsDeletingBatch(true)
          void deleteGenerations(targets).finally(() => {
            setIsDeletingBatch(false)
            setPendingHistoryBatch(false)
            setHistorySelectMode(false)
            setSelectedHistoryKeys(new Set())
          })
        }}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null)
        }}
        title={t('Delete this voice?')}
        desc={t(
          'The cloned voice is removed for everyone on this site. This cannot be undone.'
        )}
        destructive
        confirmText={t('Delete')}
        isLoading={isDeleting}
        handleConfirm={() => void handleDelete()}
      />

      <ConfirmDialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null)
        }}
        title={t('Edit this voice')}
        desc={t(
          'Name, language, gender and accent are display labels. The recording and the voice id stay the same.'
        )}
        confirmText={t('Save')}
        isLoading={isRenaming}
        disabled={
          !renameDraft.trim() ||
          (renameDraft.trim() === renameTarget?.name &&
            labelLanguage === (renameTarget?.labels?.language ?? '') &&
            labelGender === (renameTarget?.labels?.gender ?? '') &&
            labelAccent === (renameTarget?.labels?.accent ?? ''))
        }
        handleConfirm={() => void handleRename()}
      >
        <Input
          aria-label={t('Voice name')}
          maxLength={40}
          placeholder={t('Voice name')}
          value={renameDraft}
          onChange={(event) => setRenameDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            void handleRename()
          }}
        />
        {/* 语言、性别、口音是展示标签，不参与生成；克隆时不用选，建完随时改。 */}
        <div className='grid gap-3 sm:grid-cols-3'>
          <div className='space-y-2'>
            <Label>{t('Language')}</Label>
            <Select
              items={[
                { value: '', label: t('Not set') },
                ...LABEL_LANGUAGES.map((value) => ({ value, label: value })),
              ]}
              value={labelLanguage}
              onValueChange={(value) => setLabelLanguage(value ?? '')}
            >
              <SelectTrigger className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value=''>{t('Not set')}</SelectItem>
                {LABEL_LANGUAGES.map((value) => (
                  <SelectItem key={value} value={value}>
                    {value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className='space-y-2'>
            <Label>{t('Gender')}</Label>
            <Select
              items={[
                { value: '', label: t('Not set') },
                { value: 'Female', label: t('Female') },
                { value: 'Male', label: t('Male') },
              ]}
              value={labelGender}
              onValueChange={(value) => setLabelGender(value ?? '')}
            >
              <SelectTrigger className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value=''>{t('Not set')}</SelectItem>
                <SelectItem value='Female'>{t('Female')}</SelectItem>
                <SelectItem value='Male'>{t('Male')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className='space-y-2'>
            <Label>{t('Accent')}</Label>
            <Select
              items={[
                { value: '', label: t('Not set') },
                ...LABEL_ACCENTS.map((value) => ({
                  value,
                  label: translateVoiceAccent(value, t),
                })),
              ]}
              value={labelAccent}
              onValueChange={(value) => setLabelAccent(value ?? '')}
            >
              <SelectTrigger className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value=''>{t('Not set')}</SelectItem>
                {LABEL_ACCENTS.map((value) => (
                  <SelectItem key={value} value={value}>
                    {translateVoiceAccent(value, t)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </ConfirmDialog>

      <ConfirmDialog
        open={pendingStow !== null}
        onOpenChange={(open) => {
          if (!open) setPendingStow(null)
        }}
        title={t('Put this voice away?')}
        desc={t(
          'It stops using a slot and the recording is kept. Click Enable whenever you want it back.'
        )}
        confirmText={t('Put away')}
        isLoading={isStowing}
        handleConfirm={() => void handleStow()}
      />

      <ConfirmDialog
        open={pendingPublic !== null}
        onOpenChange={(open) => {
          if (!open) setPendingPublic(null)
        }}
        title={t('Let everyone on this site use this voice?')}
        desc={t(
          "Please confirm this is your own voice, or that you have the voice owner's permission. Using someone else's voice may get your account banned."
        )}
        confirmText={t('I confirm')}
        handleConfirm={() => {
          const target = pendingPublic
          setPendingPublic(null)
          if (target) void setVoiceVisibility(target.voice_id, 'public')
        }}
      />
    </div>
  )
}
