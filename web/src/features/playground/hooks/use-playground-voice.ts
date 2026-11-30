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
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { useAudioPlayback } from '@/hooks/use-audio-playback'

import {
  cloneOfficialVoice,
  cloneUserVoice,
  deleteUserVoice,
  deleteVoiceGeneration,
  describeSpeechError,
  getVoiceGenerationAudio,
  getUserModels,
  getUserVoices,
  listVoiceGenerations,
  promoteVoiceToOfficial,
  renameUserVoice,
  restoreUserVoice,
  saveVoiceGeneration,
  shareVoiceGeneration,
  stowUserVoice,
  synthesizeSpeech,
  synthesizeSpeechStream,
  unshareVoiceGeneration,
  updateUserVoiceVisibility,
  voiceShareAudioUrl,
} from '../api'
import { STORAGE_KEYS } from '../constants'
import {
  applyPronunciations,
  DEFAULT_SEGMENT_CHARS,
  isSpeechSegmentationMode,
  normalizePronunciationRules,
  SEGMENT_CHAR_OPTIONS,
} from '../lib/voice/speech-segments'
import {
  filterSpeechText,
  hasAudioTags,
  isSpeechFilter,
} from '../lib/voice/speech-text'
import {
  getVoiceProviderForModel,
  getVoiceProviderForVoice,
  getVoiceProviders,
  getVoiceSpeedRange,
  isCommercialVoiceModel,
  isOfficialVoice,
  OFFICIAL_VOICE_GROUP,
  preferredVoiceModel,
  requiredVoiceModel,
  switchVoiceProvider,
  THIRD_PARTY_VOICE_GROUP,
  type VoiceProvider,
  VOICE_PROVIDERS,
} from '../lib/voice/voice-model-options'
import type {
  Message,
  ModelOption,
  PlaygroundMode,
  VoiceAudioEffects,
  VoiceCatalog,
  VoiceConfig,
  VoiceGeneration,
  VoiceGenerationRecord,
  VoiceLibraryItem,
  VoiceOption,
  VoiceSettings,
} from '../types'

const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  stability: 0.5,
  similarityBoost: 0.75,
  style: 0,
  useSpeakerBoost: true,
  speed: 1,
  pitch: 0,
  vol: 1,
}

const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  model: '',
  voiceId: '',
  autoSpeak: false,
  settings: DEFAULT_VOICE_SETTINGS,
  speechFilter: 'all',
  pronunciations: [],
  segmentChars: DEFAULT_SEGMENT_CHARS,
  segmentationMode: 'auto',
}

function parseVoiceProvider(raw: unknown): VoiceProvider | undefined {
  return VOICE_PROVIDERS.find((provider) => provider === raw)
}

function clampSetting(
  value: unknown,
  min: number,
  max: number,
  fallback: number
): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

function parseVoiceSettings(
  raw: unknown,
  provider?: VoiceProvider
): VoiceSettings {
  if (!raw || typeof raw !== 'object') return DEFAULT_VOICE_SETTINGS
  const input = raw as Partial<VoiceSettings>
  const speedRange =
    provider === 'minimax' || provider === 'capcut'
      ? { min: 0.5, max: 2 }
      : { min: 0.7, max: 1.2 }
  return {
    stability: clampSetting(
      input.stability,
      0,
      1,
      DEFAULT_VOICE_SETTINGS.stability
    ),
    similarityBoost: clampSetting(
      input.similarityBoost,
      0,
      1,
      DEFAULT_VOICE_SETTINGS.similarityBoost
    ),
    style: clampSetting(input.style, 0, 1, DEFAULT_VOICE_SETTINGS.style),
    useSpeakerBoost:
      typeof input.useSpeakerBoost === 'boolean'
        ? input.useSpeakerBoost
        : DEFAULT_VOICE_SETTINGS.useSpeakerBoost,
    speed: clampSetting(
      input.speed,
      speedRange.min,
      speedRange.max,
      DEFAULT_VOICE_SETTINGS.speed
    ),
    pitch: Math.round(
      clampSetting(input.pitch, -12, 12, DEFAULT_VOICE_SETTINGS.pitch)
    ),
    vol: clampSetting(input.vol, 0.1, 2, DEFAULT_VOICE_SETTINGS.vol),
    cloneStrength:
      input.cloneStrength === undefined
        ? undefined
        : clampSetting(input.cloneStrength, 0, 1, 0.5),
  }
}

const PROCESSING_POLL_MS = 4_000
const MAX_GENERATIONS = 24

function parseLibraryVoice(raw: unknown): VoiceLibraryItem | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const item = raw as Partial<VoiceLibraryItem>
  if (typeof item.voice_id !== 'string' || !item.voice_id) return undefined
  return {
    voice_id: item.voice_id,
    name: typeof item.name === 'string' ? item.name : item.voice_id,
    description: typeof item.description === 'string' ? item.description : '',
    preview_url: typeof item.preview_url === 'string' ? item.preview_url : '',
    labels:
      item.labels && typeof item.labels === 'object' ? item.labels : undefined,
    source: 'library',
    provider: typeof item.provider === 'string' ? item.provider : undefined,
    official: isOfficialVoice(item),
    preview_proxied: item.preview_proxied === true,
    // The commercial markers decide which model may speak the saved voice.
    commercial: item.commercial === true,
    commercial_rate:
      typeof item.commercial_rate === 'number'
        ? item.commercial_rate
        : undefined,
    commercial_model:
      typeof item.commercial_model === 'string'
        ? item.commercial_model
        : undefined,
  }
}

function loadVoiceConfig(): VoiceConfig {
  if (typeof window === 'undefined') return DEFAULT_VOICE_CONFIG
  try {
    const raw = window.localStorage.getItem(STORAGE_KEYS.VOICE)
    if (!raw) return DEFAULT_VOICE_CONFIG
    const parsed = JSON.parse(raw) as Partial<VoiceConfig>
    const model = typeof parsed.model === 'string' ? parsed.model : ''
    const voiceId = typeof parsed.voiceId === 'string' ? parsed.voiceId : ''
    const libraryVoice = parseLibraryVoice(parsed.libraryVoice)
    const modelProvider = getVoiceProviderForModel(model)
    const voiceProvider =
      parseVoiceProvider(parsed.voiceProvider) ??
      getVoiceProviderForVoice(
        libraryVoice ?? (voiceId ? { voice_id: voiceId } : undefined),
        modelProvider
      )
    return {
      model,
      provider: modelProvider,
      voiceId,
      voiceProvider,
      autoSpeak: parsed.autoSpeak === true,
      settings: parseVoiceSettings(
        parsed.settings,
        voiceProvider ?? modelProvider
      ),
      speechFilter: isSpeechFilter(parsed.speechFilter)
        ? parsed.speechFilter
        : 'all',
      libraryVoice,
      pronunciations: normalizePronunciationRules(parsed.pronunciations),
      segmentChars: (SEGMENT_CHAR_OPTIONS as readonly number[]).includes(
        Number(parsed.segmentChars)
      )
        ? Number(parsed.segmentChars)
        : DEFAULT_SEGMENT_CHARS,
      segmentationMode: isSpeechSegmentationMode(parsed.segmentationMode)
        ? parsed.segmentationMode
        : 'auto',
      audioEffects: parseAudioEffects(parsed.audioEffects),
    }
  } catch {
    return DEFAULT_VOICE_CONFIG
  }
}

/** Official-route post-processing; kept when every picked entry is valid. */
function parseAudioEffects(raw: unknown): VoiceAudioEffects | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const input = raw as Partial<VoiceAudioEffects>
  const effects: VoiceAudioEffects = {}
  if (typeof input.filterPresetId === 'string' && input.filterPresetId) {
    effects.filterPresetId = input.filterPresetId
  }
  if (typeof input.distance === 'number' && input.distance > 0) {
    effects.distance = input.distance
  }
  if (typeof input.environmentId === 'string' && input.environmentId) {
    effects.environmentId = input.environmentId
  }
  if (typeof input.backgroundNoiseId === 'string' && input.backgroundNoiseId) {
    effects.backgroundNoiseId = input.backgroundNoiseId
  }
  if (typeof input.pan === 'number' && input.pan !== 0) {
    effects.pan = input.pan
  }
  return Object.keys(effects).length ? effects : undefined
}

function loadMode(): PlaygroundMode {
  if (typeof window === 'undefined') return 'chat'
  return window.localStorage.getItem(STORAGE_KEYS.MODE) === 'voice'
    ? 'voice'
    : 'chat'
}

function saveVoiceConfig(config: VoiceConfig): void {
  try {
    window.localStorage.setItem(STORAGE_KEYS.VOICE, JSON.stringify(config))
  } catch {
    // localStorage may be unavailable (private mode); the UI still works.
  }
}

function saveMode(mode: PlaygroundMode): void {
  try {
    window.localStorage.setItem(STORAGE_KEYS.MODE, mode)
  } catch {
    // ignore
  }
}

function historyGeneration(record: VoiceGenerationRecord): VoiceGeneration {
  return {
    key: record.id,
    id: record.id,
    text: record.text,
    model: record.model,
    voiceId: record.voice_id,
    voiceName: record.voice_name || record.voice_id,
    createdAt: record.created_at * 1000,
    segmentIndex: record.segment_index || undefined,
    segmentTotal: record.segment_total || undefined,
    shareToken: record.share_token,
  }
}

function mergeHistory(
  current: VoiceGeneration[],
  records: VoiceGenerationRecord[]
): VoiceGeneration[] {
  const known = new Set(current.map((item) => item.key))
  const cloud = records
    .map(historyGeneration)
    .filter((item) => !known.has(item.key))
  return [...current, ...cloud]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, MAX_GENERATIONS)
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  document.execCommand('copy')
  textarea.remove()
}

interface UsePlaygroundVoiceOptions {
  group: string
  messages: Message[]
  /**
   * Audio models already fetched for each group (the standalone voice studio
   * gets them from the speech-group probe). When present for the current
   * group, the hook uses them instead of requesting the same list again.
   */
  modelsByGroup?: Record<string, ModelOption[]>
}

export function usePlaygroundVoice({
  group,
  messages,
  modelsByGroup,
}: UsePlaygroundVoiceOptions) {
  const { t } = useTranslation()
  const [mode, setModeState] = useState<PlaygroundMode>(loadMode)
  const [config, setConfigState] = useState<VoiceConfig>(loadVoiceConfig)
  const [models, setModels] = useState<ModelOption[]>([])
  const [catalog, setCatalog] = useState<VoiceCatalog>({
    voices: [],
  })
  const [isCatalogLoading, setIsCatalogLoading] = useState(false)
  const [isGenerating, setIsGenerating] = useState(false)
  const [generations, setGenerations] = useState<VoiceGeneration[]>([])
  const [isHistoryLoading, setIsHistoryLoading] = useState(true)
  const [loadingGenerationKey, setLoadingGenerationKey] = useState<
    string | null
  >(null)
  const [batchProgress, setBatchProgress] = useState<{
    done: number
    total: number
  } | null>(null)
  const batchCancelRef = useRef(false)
  const { playback, play: playUrl, stop: stopAudio } = useAudioPlayback()
  const speakingKey =
    playback.status === 'loading' || playback.status === 'playing'
      ? playback.key
      : null
  const objectUrlsRef = useRef<Set<string>>(new Set())
  const seenMessagesRef = useRef<Set<string>>(new Set())
  const mountedAtRef = useRef(Date.now())
  // The group a catalog was last loaded for. A voice can be valid in one group
  // and refused by another (official clones do not exist on the third-party
  // route, Vibi presets do not exist on the official one), so a group switch
  // has to drop the stale selection instead of sending it and taking a 400.
  const catalogGroupRef = useRef<string | null>(null)

  const setMode = useCallback((next: PlaygroundMode) => {
    setModeState(next)
    saveMode(next)
  }, [])

  const updateConfig = useCallback(
    <K extends keyof VoiceConfig>(key: K, value: VoiceConfig[K]) => {
      setConfigState((prev) => {
        const next = { ...prev, [key]: value }
        if (key === 'model' && typeof value === 'string') {
          next.provider = getVoiceProviderForModel(value)
        }
        // Choosing a catalog voice drops a previously picked library voice;
        // keeping it would leave a stale entry in the picker.
        if (key === 'voiceId' && prev.libraryVoice?.voice_id !== value) {
          next.libraryVoice = undefined
        }
        if (key === 'voiceId' && typeof value === 'string') {
          let selectedVoice: VoiceOption | VoiceLibraryItem | undefined
          if (value) {
            const catalogVoice = catalog.voices.find(
              (voice) => voice.voice_id === value
            )
            let libraryVoice = prev.libraryVoice
            if (!libraryVoice || libraryVoice.voice_id !== value) {
              libraryVoice = { voice_id: value, name: value }
            }
            selectedVoice = catalogVoice ?? libraryVoice
            // Re-picking a library voice from the picker must keep the price
            // aligned the same way the library dialog does.
            if (prev.libraryVoice?.voice_id === value) {
              const required = requiredVoiceModel(prev.libraryVoice)
              if (required) {
                next.model = required
                next.provider = getVoiceProviderForModel(required)
              } else if (isCommercialVoiceModel(prev.model)) {
                const fallback = preferredVoiceModel(models, 'elevenlabs')
                if (fallback) {
                  next.model = fallback
                  next.provider = getVoiceProviderForModel(fallback)
                }
              }
            }
          }
          next.voiceProvider = getVoiceProviderForVoice(
            selectedVoice,
            value ? prev.provider : undefined
          )
        }
        saveVoiceConfig(next)
        return next
      })
    },
    [catalog.voices, models]
  )

  const selectLibraryVoice = useCallback(
    (voice: VoiceLibraryItem) => {
      const voiceProvider =
        getVoiceProviderForVoice(voice) ??
        getVoiceProviderForModel(config.model)
      const required = requiredVoiceModel(voice)
      const leavingCommercial =
        !required && isCommercialVoiceModel(config.model)
          ? preferredVoiceModel(models, 'elevenlabs')
          : undefined
      setConfigState((prev) => {
        const next = {
          ...prev,
          voiceId: voice.voice_id,
          voiceProvider,
          libraryVoice: {
            ...voice,
            source: 'library',
            official: isOfficialVoice(voice),
          },
        }
        if (required) {
          next.model = required
          next.provider = getVoiceProviderForModel(required)
        } else if (leavingCommercial) {
          next.model = leavingCommercial
          next.provider = getVoiceProviderForModel(leavingCommercial)
        }
        saveVoiceConfig(next)
        return next
      })
      // The price changes with the model, so say so instead of letting the
      // picker change silently.
      if (required) {
        toast.info(t('Switched to the 3× model for this voice.'))
      } else if (leavingCommercial) {
        toast.info(
          t('Switched back to {{model}}; this voice has no commercial fee.', {
            model: leavingCommercial,
          })
        )
      }
    },
    [config.model, models, t]
  )

  const updateSettings = useCallback((patch: Partial<VoiceSettings>) => {
    setConfigState((prev) => {
      const next = { ...prev, settings: { ...prev.settings, ...patch } }
      saveVoiceConfig(next)
      return next
    })
  }, [])

  const selectProvider = useCallback(
    (provider: VoiceProvider) => {
      setConfigState((prev) => {
        const next = switchVoiceProvider(prev, models, provider)
        if (next === prev) return prev
        saveVoiceConfig(next)
        return next
      })
    },
    [models]
  )

  useEffect(() => {
    if (playback.status === 'error') toast.error(t('Unable to play audio'))
  }, [playback, t])

  // Release every object URL when the playground unmounts.
  useEffect(
    () => () => {
      stopAudio()
      for (const url of objectUrlsRef.current) URL.revokeObjectURL(url)
      objectUrlsRef.current.clear()
    },
    [stopAudio]
  )

  const applyModels = useCallback((list: ModelOption[]) => {
    // A caller that builds `modelsByGroup` inline hands over a fresh array on
    // every render; without this value check the seeding effect would set
    // state forever.
    setModels((prev) =>
      prev.length === list.length &&
      prev.every((item, index) => item.value === list[index]?.value)
        ? prev
        : list
    )
    setConfigState((prev) => {
      // A commercial library voice saved under a flat-price model (an older
      // selection, or a picker whose cached model list lagged) would be
      // refused; correct it as soon as the saved configuration loads.
      const required = prev.libraryVoice
        ? requiredVoiceModel(prev.libraryVoice)
        : undefined
      if (required && prev.model !== required) {
        const corrected = {
          ...prev,
          model: required,
          provider: getVoiceProviderForModel(required),
        }
        saveVoiceConfig(corrected)
        return corrected
      }
      // Keep a saved model even if it is no longer in this group's live
      // list. The UI can explain that it is unavailable without silently
      // switching the user's selection.
      if (prev.model) return prev
      const model =
        list.find((item) => getVoiceProviderForModel(item.value))?.value ??
        list[0]?.value ??
        ''
      const next = {
        ...prev,
        model,
        provider: getVoiceProviderForModel(model),
      }
      saveVoiceConfig(next)
      return next
    })
  }, [])

  // Audio model list for the voice picker and the standalone voice studio.
  useEffect(() => {
    // The speech-group probe already loaded this group's audio models for the
    // studio; requesting them again would double the first-visit round trips.
    const seeded = modelsByGroup?.[group]
    if (seeded) {
      applyModels(seeded)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const list = await getUserModels(group, 'audio')
        if (cancelled) return
        applyModels(list)
      } catch {
        if (!cancelled) setModels([])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [group, modelsByGroup, applyModels])

  // Cloud history survives reloads and devices; a failed request (anonymous,
  // offline) just leaves the studio with this session's clips.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const records = await listVoiceGenerations()
        if (cancelled) return
        setGenerations((prev) => mergeHistory(prev, records))
      } catch {
        // History is optional; never surface an error for it.
      } finally {
        if (!cancelled) setIsHistoryLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const loadCatalog = useCallback(async () => {
    if (!config.model) return
    setIsCatalogLoading(true)
    try {
      const next = await getUserVoices(config.model, group)
      const previousGroup = catalogGroupRef.current
      catalogGroupRef.current = group
      const groupChanged = previousGroup !== null && previousGroup !== group
      setCatalog(next)
      setConfigState((prev) => {
        if (next.voices.some((voice) => voice.voice_id === prev.voiceId)) {
          return prev
        }
        // A voice picked from the ElevenLabs library is not part of the
        // channel catalog; do not replace it with the fallback preset.
        if (prev.libraryVoice?.voice_id === prev.voiceId) {
          return prev
        }
        if (prev.voiceId && !groupChanged) {
          // Model/provider changes never silently replace a selected voice.
          // The picker preserves it and marks the mismatch below.
          return prev
        }
        const modelProvider =
          getVoiceProviderForModel(prev.model) ?? prev.provider
        const availableVoices = modelProvider
          ? next.voices.filter(
              (voice) =>
                getVoiceProviderForVoice(voice, modelProvider) === modelProvider
            )
          : []
        const fallback =
          availableVoices.find(
            (voice) => voice.voice_id === next.default_voice_id
          ) ??
          availableVoices.find((voice) => voice.source === 'preset') ??
          availableVoices.find(
            (voice) =>
              voice.status !== 'failed' && voice.status !== 'processing'
          )
        if (!fallback) return prev
        const updated = {
          ...prev,
          voiceId: fallback.voice_id,
          voiceProvider: getVoiceProviderForVoice(fallback, prev.provider),
        }
        saveVoiceConfig(updated)
        return updated
      })
    } catch (error) {
      toast.error(await describeSpeechError(error))
    } finally {
      setIsCatalogLoading(false)
    }
  }, [config.model, group])

  // Catalog for the selected model; keep polling while a clone is processing.
  useEffect(() => {
    void loadCatalog()
  }, [loadCatalog])

  const hasProcessing = catalog.voices.some(
    (voice) => voice.source === 'cloned' && voice.status === 'processing'
  )
  useEffect(() => {
    if (!hasProcessing) return
    const timer = window.setInterval(() => {
      void loadCatalog()
    }, PROCESSING_POLL_MS)
    return () => window.clearInterval(timer)
  }, [hasProcessing, loadCatalog])

  const catalogVoice = catalog.voices.find(
    (voice) => voice.voice_id === config.voiceId
  )
  const currentVoice =
    catalogVoice ??
    (config.libraryVoice?.voice_id === config.voiceId
      ? {
          voice_id: config.libraryVoice.voice_id,
          name: config.libraryVoice.name,
          labels: {
            gender: config.libraryVoice.labels?.gender,
            language: config.libraryVoice.labels?.language,
          },
          source: 'library',
          status: 'ready',
          provider: config.libraryVoice.provider,
          official: config.libraryVoice.official,
        }
      : undefined)

  const modelProvider =
    getVoiceProviderForModel(config.model) ?? config.provider
  const selectedVoiceProvider = getVoiceProviderForVoice(
    currentVoice ?? (config.voiceId ? { voice_id: config.voiceId } : undefined),
    config.voiceProvider ?? modelProvider
  )
  // Cloned voices are synthesized by the adapter that owns them, whichever
  // model family the channel exposes, so a clone is never a provider mismatch.
  const isClonedVoice = currentVoice?.source === 'cloned'
  const providerMismatch =
    Boolean(config.voiceId) &&
    !isClonedVoice &&
    (!getVoiceProviderForModel(config.model) ||
      Boolean(
        modelProvider &&
        selectedVoiceProvider &&
        modelProvider !== selectedVoiceProvider
      ))
  const modelAvailable =
    Boolean(config.model) && models.some((item) => item.value === config.model)
  // Zero in on the two facts the synthesis guard needs, so the callback's
  // dependencies stay scalars: the selected voice object itself is rebuilt on
  // every render when it comes from the library.
  const currentVoiceIsOfficial = currentVoice?.official === true
  const currentVoiceIsKnown = currentVoice !== undefined

  const synthesize = useCallback(
    async (
      text: string,
      options?: { live?: boolean }
    ): Promise<{ blob: Blob; playedLive: boolean } | null> => {
      // Apply the user's pronunciation overrides before the length check so a
      // rule that expands an acronym is billed as what is actually spoken.
      const content = applyPronunciations(
        text.trim(),
        config.pronunciations
      ).trim()
      if (!content) return null
      if (!config.model || !config.voiceId) {
        toast.error(t('Select a speech model and a voice first'))
        return null
      }
      if (!modelAvailable || !modelProvider) {
        toast.error(t('This speech model is not available for this account.'))
        return null
      }
      if (providerMismatch) {
        toast.error(
          t(
            'The saved voice belongs to another provider. Choose a matching voice before generating.'
          )
        )
        return null
      }
      // Square-bracket delivery tags only exist on the official route: the
      // third-party route deletes them before synthesis and the clone engines
      // read them aloud. Either way the request looks expressive and comes back
      // flat. Switching to an official voice behind the user's back is worse —
      // they pay for and keep a voice they never chose — so refuse and say why.
      const voiceIsOfficial =
        currentVoiceIsOfficial || config.libraryVoice?.official === true
      const voiceIsKnown = currentVoiceIsKnown
      const voiceName = currentVoice?.name ?? config.voiceId
      if (hasAudioTags(content) && group === THIRD_PARTY_VOICE_GROUP) {
        toast.error(
          t(
            '「语音-第三方」分组不支持 [标签]：服务端会把方括号内容整段删掉，念出来是平铺的，也不会报错。要情绪标签，请把分组切到「语音-官方」并选一个官方音色；要留在这个分组，请把方括号标签去掉。'
          )
        )
        return null
      }
      if (hasAudioTags(content) && voiceIsKnown && !voiceIsOfficial) {
        toast.error(
          t(
            '音色「{{name}}」不支持 [标签]：方括号里的情绪指令只有官方音色才会生效，其他音色会把它当普通文字念出来或者直接删掉。想「自己的音色 + 情绪标签」一起用，请在「语音-官方」分组里打开克隆，引擎选「官方」重新克隆一次；只想用预置音色的话，选一个官方音色即可。',
            { name: voiceName }
          )
        )
        return null
      }
      if (group === OFFICIAL_VOICE_GROUP && voiceIsKnown && !voiceIsOfficial) {
        toast.error(
          t(
            '「语音-官方」分组只合成官方音色，当前选的「{{name}}」不在其中。想留在这个分组继续用自己的声音，请用「官方引擎」重新克隆一次；想马上用它，把分组换成「语音-第三方」就行（免费）。',
            { name: voiceName }
          )
        )
        return null
      }
      // Official premade and shared-library voices also play on the third-party
      // route, but a clone that lives on the official account does not: the
      // third-party upstream has never seen that id. Refuse here instead of
      // letting the request fail upstream with a message the caller cannot act
      // on. `engine` is only set for site users' official clones.
      if (
        group === THIRD_PARTY_VOICE_GROUP &&
        currentVoice?.engine === 'official'
      ) {
        toast.error(
          t(
            '「语音-第三方」分组不能用官方账号上的克隆音色（录音克隆和「一句话生成」都算）。想用它，请把上方分组切到「语音-官方」；想留在这个免费分组，就在音色列表里换一个预置音色或第三方音色。'
          )
        )
        return null
      }
      const voiceId = config.voiceId
      const model = config.model
      // Cloned voices, MiniMax system voices and CapCut voices are rendered
      // by their own providers, which understand speed/pitch/volume but not
      // the ElevenLabs expressiveness knobs. MiniMax and CapCut also need the
      // voice's own language.
      const provider = modelProvider
      const speedRange = getVoiceSpeedRange(provider)
      const speed = Math.min(
        speedRange.max,
        Math.max(speedRange.min, config.settings.speed)
      )
      const settings =
        provider === 'elevenlabs'
          ? { ...config.settings, speed }
          : {
              speed,
              pitch: config.settings.pitch,
              vol: config.settings.vol,
            }
      const language =
        provider === 'minimax' || provider === 'capcut'
          ? config.libraryVoice?.labels?.language
          : undefined
      // Dictionaries are applied on the official account only, so they ride
      // along exactly when the official group is in use.
      const dictionaryIds =
        group === OFFICIAL_VOICE_GROUP && config.officialDictionaryId
          ? [config.officialDictionaryId]
          : undefined
      // Audio effects post-process the official speech route the same way.
      const effects =
        provider === 'elevenlabs' && group === OFFICIAL_VOICE_GROUP
          ? config.audioEffects
          : undefined
      try {
        if (options?.live === false) {
          // Batches play in script order afterwards; streaming each segment
          // live would talk over the next one, so download plainly.
          const blob = await synthesizeSpeech(
            model,
            content,
            voiceId,
            settings,
            language,
            provider,
            group,
            dictionaryIds,
            effects
          )
          return blob ? { blob, playedLive: false } : null
        }
        // The official route streams while it renders; the caller skips its
        // follow-up autoplay when the stream already played.
        return await synthesizeSpeechStream(
          model,
          content,
          voiceId,
          settings,
          language,
          provider,
          group,
          dictionaryIds,
          effects
        )
      } catch (error) {
        toast.error(await describeSpeechError(error))
        return null
      }
    },
    [
      config.libraryVoice?.official,
      config.model,
      config.voiceId,
      config.officialDictionaryId,
      config.audioEffects,
      config.settings,
      config.pronunciations,
      currentVoice?.name,
      currentVoice?.engine,
      currentVoiceIsOfficial,
      currentVoiceIsKnown,
      modelAvailable,
      modelProvider,
      providerMismatch,
      config.libraryVoice?.labels?.language,
      group,
      t,
    ]
  )

  const addGeneration = useCallback(
    (
      content: string,
      blob: Blob,
      segment?: { index: number; total: number }
    ): VoiceGeneration => {
      const url = URL.createObjectURL(blob)
      objectUrlsRef.current.add(url)
      const generation: VoiceGeneration = {
        key: crypto.randomUUID(),
        text: content,
        model: config.model,
        voiceId: config.voiceId,
        voiceName: currentVoice?.name ?? config.voiceId,
        url,
        createdAt: Date.now(),
        segmentIndex: segment?.index,
        segmentTotal: segment?.total,
      }
      setGenerations((prev) => {
        const next = [generation, ...prev]
        for (const dropped of next.slice(MAX_GENERATIONS)) {
          if (dropped.url) {
            URL.revokeObjectURL(dropped.url)
            objectUrlsRef.current.delete(dropped.url)
          }
        }
        return next.slice(0, MAX_GENERATIONS)
      })
      return generation
    },
    [config.model, config.voiceId, currentVoice?.name]
  )

  const persistGeneration = useCallback(
    async (generation: VoiceGeneration, blob: Blob) => {
      if (!generation.model || !generation.voiceId) return
      try {
        const record = await saveVoiceGeneration({
          blob,
          text: generation.text,
          model: generation.model,
          voiceId: generation.voiceId,
          voiceName: generation.voiceName,
          segmentIndex: generation.segmentIndex,
          segmentTotal: generation.segmentTotal,
        })
        if (!record) return
        setGenerations((prev) =>
          prev.map((item) =>
            item.key === generation.key
              ? {
                  ...item,
                  id: record.id,
                  shareToken: record.share_token,
                  createdAt: record.created_at * 1000,
                }
              : item
          )
        )
      } catch {
        // Saving is best-effort: the clip still plays from this session and
        // simply will not appear on other devices.
      }
    },
    []
  )

  const generate = useCallback(
    async (text: string) => {
      const content = text.trim()
      if (!content || isGenerating) return
      setIsGenerating(true)
      try {
        const result = await synthesize(content)
        if (!result) return
        const generation = addGeneration(content, result.blob)
        // A streamed generation already played live; replaying it here would
        // start the clip over from the beginning.
        if (!result.playedLive && generation.url) {
          playUrl(generation.url, generation.key)
        }
        await persistGeneration(generation, result.blob)
      } finally {
        setIsGenerating(false)
      }
    },
    [addGeneration, isGenerating, persistGeneration, playUrl, synthesize]
  )

  const generateBatch = useCallback(
    async (texts: string[]) => {
      // Cap a single batch so a short-lived object URL per clip stays bounded.
      const segments = texts
        .map((item) => item.trim())
        .filter(Boolean)
        .slice(0, MAX_GENERATIONS)
      if (segments.length === 0 || isGenerating) return
      batchCancelRef.current = false
      setIsGenerating(true)
      setBatchProgress({ done: 0, total: segments.length })
      const batchKeys: string[] = []
      try {
        for (let index = 0; index < segments.length; index++) {
          if (batchCancelRef.current) break
          const result = await synthesize(segments[index], { live: false })
          if (!result) break
          const generation = addGeneration(segments[index], result.blob, {
            index: index + 1,
            total: segments.length,
          })
          batchKeys.push(generation.key)
          await persistGeneration(generation, result.blob)
          setBatchProgress({ done: index + 1, total: segments.length })
        }
        if (batchKeys.length > 1) {
          // Segments were prepended one by one, so the list would read n…1.
          // Restore script order at the front so playback starts at part 1.
          setGenerations((prev) => {
            const byKey = new Map(prev.map((item) => [item.key, item]))
            const ordered = batchKeys.flatMap((key) => {
              const item = byKey.get(key)
              return item ? [item] : []
            })
            const rest = prev.filter((item) => !batchKeys.includes(item.key))
            return [...ordered, ...rest].slice(0, MAX_GENERATIONS)
          })
        }
      } finally {
        setIsGenerating(false)
        setBatchProgress(null)
      }
    },
    [addGeneration, isGenerating, persistGeneration, synthesize]
  )

  const cancelBatch = useCallback(() => {
    batchCancelRef.current = true
  }, [])

  // Cloud records carry no audio URL until playback, so the first play or
  // download fetches the blob and caches its object URL for this session.
  const ensureGenerationUrl = useCallback(
    async (generation: VoiceGeneration): Promise<string | null> => {
      if (generation.url) return generation.url
      if (!generation.id) return null
      setLoadingGenerationKey(generation.key)
      try {
        const blob = await getVoiceGenerationAudio(generation.id)
        const url = URL.createObjectURL(blob)
        objectUrlsRef.current.add(url)
        setGenerations((prev) =>
          prev.map((item) =>
            item.key === generation.key ? { ...item, url } : item
          )
        )
        return url
      } catch {
        toast.error(t('Failed to load audio'))
        return null
      } finally {
        setLoadingGenerationKey(null)
      }
    },
    [t]
  )

  const playGeneration = useCallback(
    async (generation: VoiceGeneration) => {
      if (speakingKey === generation.key) {
        stopAudio()
        return
      }
      if (loadingGenerationKey === generation.key) return
      const url = await ensureGenerationUrl(generation)
      if (url) playUrl(url, generation.key)
    },
    [ensureGenerationUrl, loadingGenerationKey, playUrl, speakingKey, stopAudio]
  )

  const downloadGeneration = useCallback(
    async (generation: VoiceGeneration) => {
      const url = await ensureGenerationUrl(generation)
      if (!url) return
      const link = document.createElement('a')
      link.href = url
      link.download = `speech-${generation.createdAt}.mp3`
      link.rel = 'noopener'
      document.body.appendChild(link)
      link.click()
      link.remove()
    },
    [ensureGenerationUrl]
  )

  const shareGeneration = useCallback(
    async (generation: VoiceGeneration) => {
      if (!generation.id) {
        toast.error(t('Save the clip before sharing it'))
        return
      }
      try {
        const token =
          generation.shareToken ?? (await shareVoiceGeneration(generation.id))
        await copyText(voiceShareAudioUrl(token))
        setGenerations((prev) =>
          prev.map((item) =>
            item.key === generation.key ? { ...item, shareToken: token } : item
          )
        )
        toast.success(t('Share link copied'))
      } catch {
        toast.error(t('Failed to create share link'))
      }
    },
    [t]
  )

  const unshareGeneration = useCallback(
    async (generation: VoiceGeneration) => {
      if (!generation.id) return
      try {
        await unshareVoiceGeneration(generation.id)
        setGenerations((prev) =>
          prev.map((item) =>
            item.key === generation.key
              ? { ...item, shareToken: undefined }
              : item
          )
        )
        toast.success(t('Sharing stopped'))
      } catch {
        toast.error(t('Failed to stop sharing'))
      }
    },
    [t]
  )

  const deleteGeneration = useCallback(
    async (generation: VoiceGeneration) => {
      try {
        if (generation.id) await deleteVoiceGeneration(generation.id)
        if (speakingKey === generation.key) stopAudio()
        setGenerations((prev) => {
          const target = prev.find((item) => item.key === generation.key)
          if (target?.url) {
            URL.revokeObjectURL(target.url)
            objectUrlsRef.current.delete(target.url)
          }
          return prev.filter((item) => item.key !== generation.key)
        })
        toast.success(t('Voice clip deleted'))
      } catch {
        toast.error(t('Failed to delete voice clip'))
      }
    },
    [speakingKey, stopAudio, t]
  )

  const deleteGenerations = useCallback(
    async (targets: VoiceGeneration[]) => {
      if (targets.length === 0) return
      const removed: VoiceGeneration[] = []
      // Sequential so a long list cannot flood the history endpoint.
      for (const generation of targets) {
        try {
          if (generation.id) await deleteVoiceGeneration(generation.id)
          removed.push(generation)
        } catch {
          // Keep going; the partial result is reported once below.
        }
      }
      if (removed.length === 0) {
        toast.error(t('Failed to delete voice clip'))
        return
      }
      if (removed.some((item) => item.key === speakingKey)) stopAudio()
      setGenerations((prev) => {
        for (const target of removed) {
          const match = prev.find((item) => item.key === target.key)
          if (match?.url) {
            URL.revokeObjectURL(match.url)
            objectUrlsRef.current.delete(match.url)
          }
        }
        const keys = new Set(removed.map((item) => item.key))
        return prev.filter((item) => !keys.has(item.key))
      })
      toast.success(t('Deleted {{count}} clips', { count: removed.length }))
      if (removed.length < targets.length) {
        toast.error(t('Some clips could not be deleted'))
      }
    },
    [speakingKey, stopAudio, t]
  )

  const speak = useCallback(
    async (text: string, key: string) => {
      if (speakingKey === key) {
        stopAudio()
        return
      }
      // Reading filters only apply to chat narration; the studio synthesizes
      // exactly what the user typed.
      const content = filterSpeechText(text, config.speechFilter)
      if (!content) return
      const result = await synthesize(content)
      if (!result) return
      // A streamed narration already played through MediaSource.
      if (result.playedLive) return
      const url = URL.createObjectURL(result.blob)
      objectUrlsRef.current.add(url)
      playUrl(url, key)
    },
    [config.speechFilter, playUrl, speakingKey, stopAudio, synthesize]
  )

  const removeVoice = useCallback(
    async (voiceId: string): Promise<boolean> => {
      try {
        await deleteUserVoice(config.model, group, voiceId)
        if (config.voiceId === voiceId) updateConfig('voiceId', '')
        toast.success(t('Voice deleted'))
        await loadCatalog()
        return true
      } catch (error) {
        toast.error(await describeSpeechError(error))
        return false
      }
    },
    [config.model, config.voiceId, group, loadCatalog, t, updateConfig]
  )

  // 提交成功就直接切到刚克隆的音色：它会以处理中的状态出现在目录里，
  // 处理完成后同一条目自动可用，用户不用再回列表里翻找。
  // 克隆音色挂在实际选中的模型上：这个站点的语音分组只有 ElevenLabs 系
  // 模型，强行切到 MiniMax 会让新音色直接不可用。只有在用户还没选模型
  // 时才回退到站点上第一个可用的语音模型。
  const adoptClonedVoice = useCallback(
    (voiceId: string) => {
      if (!voiceId) return
      setConfigState((prev) => {
        const model = prev.model || models[0]?.value
        const next = {
          ...prev,
          model: model ?? prev.model,
          provider: model
            ? (getVoiceProviderForModel(model) ?? prev.provider)
            : prev.provider,
          voiceId,
          voiceProvider: model
            ? getVoiceProviderForModel(model)
            : prev.voiceProvider,
          libraryVoice: undefined,
        }
        saveVoiceConfig(next)
        return next
      })
    },
    [models]
  )

  const cloneVoice = useCallback(
    async (
      form: FormData,
      visibility: 'public' | 'private'
    ): Promise<boolean> => {
      try {
        const created = await cloneUserVoice(
          config.model,
          group,
          form,
          visibility
        )
        await loadCatalog()
        adoptClonedVoice(created.id)
        toast.success(t('Voice cloning started'), {
          description: t('The voice appears here once processing finishes.'),
        })
        return true
      } catch (error) {
        toast.error(await describeSpeechError(error))
        return false
      }
    },
    [adoptClonedVoice, config.model, group, loadCatalog, t]
  )

  // 官方克隆是同步完成的：接口返回时音色已经能用了。
  const cloneOfficialVoiceAndSelect = useCallback(
    async (form: FormData): Promise<boolean> => {
      try {
        const created = await cloneOfficialVoice(config.model, group, form)
        await loadCatalog()
        adoptClonedVoice(created.id)
        toast.success(t('Official voice is ready to use'), {
          description: t(
            'It only works in the 语音-官方 group. Unused for 7 days, it is put away; click Enable to bring it back.'
          ),
        })
        return true
      } catch (error) {
        toast.error(await describeSpeechError(error))
        return false
      }
    },
    [adoptClonedVoice, config.model, group, loadCatalog, t]
  )

  // 一句话生成的音色保存后立刻可用；它没有录音，所以不会被自动收起。
  const adoptDesignVoice = useCallback(
    async (voiceId: string): Promise<void> => {
      if (!voiceId) return
      await loadCatalog()
      adoptClonedVoice(voiceId)
      toast.success(t('Design voice is ready to use'), {
        description: t(
          'It only works in the 语音-官方 group. It was generated from a description, so it is never put away automatically.'
        ),
      })
    },
    [adoptClonedVoice, loadCatalog, t]
  )

  // 把一个已有的第三方克隆搬到官方账号：样本由这个音色自己念出来，用户不用再录音。
  // 占一个全站官方名额和一次每月操作，所以只在用户点按钮时做。
  const promoteVoice = useCallback(
    async (voiceId: string): Promise<boolean> => {
      try {
        const created = await promoteVoiceToOfficial(
          config.model,
          group,
          voiceId
        )
        await loadCatalog()
        if (created.id) adoptClonedVoice(created.id)
        toast.success(t('Moved to the official account'), {
          description: t(
            'It works in the 语音-官方 group and takes [tags]. Unused for 7 days, it is put away; click Enable to bring it back.'
          ),
        })
        return true
      } catch (error) {
        toast.error(await describeSpeechError(error))
        return false
      }
    },
    [adoptClonedVoice, config.model, group, loadCatalog, t]
  )

  // 启用会用存下的录音重建音色，占一次每月次数，所以只在用户点按钮时做。
  const restoreVoice = useCallback(
    async (voiceId: string): Promise<boolean> => {
      try {
        await restoreUserVoice(config.model, group, voiceId)
        toast.success(t('Enabled. Ready to use.'))
        await loadCatalog()
        return true
      } catch (error) {
        toast.error(await describeSpeechError(error))
        return false
      }
    },
    [config.model, group, loadCatalog, t]
  )

  // 改名和语言/性别/口音标签都只改站内展示，不花名额也不占每月次数。
  const renameVoice = useCallback(
    async (
      voiceId: string,
      name: string,
      labels?: { language_tag?: string; gender?: string; accent?: string }
    ): Promise<boolean> => {
      try {
        await renameUserVoice(config.model, group, voiceId, name, labels)
        await loadCatalog()
        toast.success(t('Voice updated'))
        return true
      } catch (error) {
        toast.error(await describeSpeechError(error))
        return false
      }
    },
    [config.model, group, loadCatalog, t]
  )

  // 收起不花每月次数：录音留着，名额让出来，之后点「启用」再重建。
  const stowVoice = useCallback(
    async (voiceId: string): Promise<boolean> => {
      try {
        await stowUserVoice(config.model, group, voiceId)
        await loadCatalog()
        toast.success(
          t(
            'Put away. It no longer uses a slot; click Enable to bring it back whenever you like.'
          )
        )
        return true
      } catch (error) {
        toast.error(await describeSpeechError(error))
        return false
      }
    },
    [config.model, group, loadCatalog, t]
  )

  // 切换私有/公开只改本站的记录，不打断上游音色本身。
  const setVoiceVisibility = useCallback(
    async (
      voiceId: string,
      visibility: 'public' | 'private'
    ): Promise<boolean> => {
      try {
        await updateUserVoiceVisibility(
          config.model,
          group,
          voiceId,
          visibility
        )
        await loadCatalog()
        toast.success(
          visibility === 'private'
            ? t('Voice is now private')
            : t('Voice is now public')
        )
        return true
      } catch (error) {
        toast.error(await describeSpeechError(error))
        return false
      }
    },
    [config.model, group, loadCatalog, t]
  )

  // Auto-read newly completed assistant replies in chat mode.
  useEffect(() => {
    if (!config.autoSpeak) return
    const last = messages.at(-1)
    if (!last || last.from !== 'assistant' || last.status !== 'complete') return
    if (seenMessagesRef.current.has(last.key)) return
    seenMessagesRef.current.add(last.key)
    // Stored history is rehydrated after mount; do not read it aloud again.
    if ((last.createdAt ?? 0) < mountedAtRef.current - 5_000) return
    const content = last.versions.at(-1)?.content
    if (!content) return
    void speak(content, last.key)
  }, [config.autoSpeak, messages, speak])

  return {
    mode,
    setMode,
    config,
    updateConfig,
    provider: modelProvider,
    providers: getVoiceProviders(models),
    selectProvider,
    modelAvailable,
    providerMismatch,
    voiceProvider: selectedVoiceProvider,
    updateSettings,
    selectLibraryVoice,
    models,
    catalog,
    currentVoice,
    isCatalogLoading,
    isGenerating,
    generations,
    isHistoryLoading,
    loadingGenerationKey,
    batchProgress,
    speakingKey,
    generate,
    generateBatch,
    cancelBatch,
    speak,
    playGeneration,
    downloadGeneration,
    shareGeneration,
    unshareGeneration,
    deleteGeneration,
    deleteGenerations,
    stopAudio,
    removeVoice,
    cloneVoice,
    cloneOfficialVoice: cloneOfficialVoiceAndSelect,
    adoptDesignVoice,
    promoteVoice,
    renameVoice,
    restoreVoice,
    setVoiceVisibility,
    stowVoice,
    reloadCatalog: loadCatalog,
  }
}
