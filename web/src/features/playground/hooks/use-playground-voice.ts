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
  cloneUserVoice,
  deleteUserVoice,
  describeSpeechError,
  getUserModels,
  getUserVoices,
  synthesizeSpeech,
} from '../api'
import { STORAGE_KEYS } from '../constants'
import {
  applyPronunciations,
  DEFAULT_SEGMENT_CHARS,
  isSpeechSegmentationMode,
  normalizePronunciationRules,
  SEGMENT_CHAR_OPTIONS,
} from '../lib/voice/speech-segments'
import { filterSpeechText, isSpeechFilter } from '../lib/voice/speech-text'
import type {
  Message,
  ModelOption,
  PlaygroundMode,
  VoiceCatalog,
  VoiceConfig,
  VoiceGeneration,
  VoiceLibraryItem,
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

function parseVoiceSettings(raw: unknown): VoiceSettings {
  if (!raw || typeof raw !== 'object') return DEFAULT_VOICE_SETTINGS
  const input = raw as Partial<VoiceSettings>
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
    speed: clampSetting(input.speed, 0.7, 1.2, DEFAULT_VOICE_SETTINGS.speed),
    pitch: Math.round(
      clampSetting(input.pitch, -12, 12, DEFAULT_VOICE_SETTINGS.pitch)
    ),
    vol: clampSetting(input.vol, 0.1, 2, DEFAULT_VOICE_SETTINGS.vol),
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
  }
}

function loadVoiceConfig(): VoiceConfig {
  if (typeof window === 'undefined') return DEFAULT_VOICE_CONFIG
  try {
    const raw = window.localStorage.getItem(STORAGE_KEYS.VOICE)
    if (!raw) return DEFAULT_VOICE_CONFIG
    const parsed = JSON.parse(raw) as Partial<VoiceConfig>
    return {
      model: typeof parsed.model === 'string' ? parsed.model : '',
      voiceId: typeof parsed.voiceId === 'string' ? parsed.voiceId : '',
      autoSpeak: parsed.autoSpeak === true,
      settings: parseVoiceSettings(parsed.settings),
      speechFilter: isSpeechFilter(parsed.speechFilter)
        ? parsed.speechFilter
        : 'all',
      libraryVoice: parseLibraryVoice(parsed.libraryVoice),
      pronunciations: normalizePronunciationRules(parsed.pronunciations),
      segmentChars: (SEGMENT_CHAR_OPTIONS as readonly number[]).includes(
        Number(parsed.segmentChars)
      )
        ? Number(parsed.segmentChars)
        : DEFAULT_SEGMENT_CHARS,
      segmentationMode: isSpeechSegmentationMode(parsed.segmentationMode)
        ? parsed.segmentationMode
        : 'auto',
    }
  } catch {
    return DEFAULT_VOICE_CONFIG
  }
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

interface UsePlaygroundVoiceOptions {
  group: string
  messages: Message[]
}

export function usePlaygroundVoice({
  group,
  messages,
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

  const setMode = useCallback((next: PlaygroundMode) => {
    setModeState(next)
    saveMode(next)
  }, [])

  const updateConfig = useCallback(
    <K extends keyof VoiceConfig>(key: K, value: VoiceConfig[K]) => {
      setConfigState((prev) => {
        const next = { ...prev, [key]: value }
        // Choosing a catalog voice drops a previously picked library voice;
        // keeping it would leave a stale entry in the picker.
        if (key === 'voiceId' && prev.libraryVoice?.voice_id !== value) {
          next.libraryVoice = undefined
        }
        saveVoiceConfig(next)
        return next
      })
    },
    []
  )

  const selectLibraryVoice = useCallback((voice: VoiceLibraryItem) => {
    setConfigState((prev) => {
      const next = {
        ...prev,
        voiceId: voice.voice_id,
        libraryVoice: { ...voice, source: 'library' },
      }
      saveVoiceConfig(next)
      return next
    })
  }, [])

  const updateSettings = useCallback((patch: Partial<VoiceSettings>) => {
    setConfigState((prev) => {
      const next = { ...prev, settings: { ...prev.settings, ...patch } }
      saveVoiceConfig(next)
      return next
    })
  }, [])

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

  // Audio model list for the voice picker and the standalone voice studio.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const list = await getUserModels(group, 'audio')
        if (cancelled) return
        setModels(list)
        setConfigState((prev) => {
          if (prev.model && list.some((item) => item.value === prev.model)) {
            return prev
          }
          const next = { ...prev, model: list[0]?.value ?? '' }
          saveVoiceConfig(next)
          return next
        })
      } catch {
        if (!cancelled) setModels([])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [group])

  const loadCatalog = useCallback(async () => {
    if (!config.model) return
    setIsCatalogLoading(true)
    try {
      const next = await getUserVoices(config.model, group)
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
        const fallback =
          next.voices.find(
            (voice) => voice.voice_id === next.default_voice_id
          ) ??
          next.voices.find((voice) => voice.source === 'preset') ??
          next.voices[0]
        if (!fallback) return prev
        const updated = { ...prev, voiceId: fallback.voice_id }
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
        }
      : undefined)

  const synthesize = useCallback(
    async (text: string): Promise<Blob | null> => {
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
      // Cloned voices are rendered by MiniMax, which understands speed,
      // pitch and volume but not the ElevenLabs expressiveness knobs.
      const settings =
        currentVoice?.source === 'cloned'
          ? {
              speed: config.settings.speed,
              pitch: config.settings.pitch,
              vol: config.settings.vol,
            }
          : config.settings
      try {
        return await synthesizeSpeech(
          config.model,
          content,
          config.voiceId,
          settings
        )
      } catch (error) {
        toast.error(await describeSpeechError(error))
        return null
      }
    },
    [
      config.model,
      config.voiceId,
      config.settings,
      config.pronunciations,
      currentVoice?.source,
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
        voiceName: currentVoice?.name ?? config.voiceId,
        url,
        createdAt: Date.now(),
        segmentIndex: segment?.index,
        segmentTotal: segment?.total,
      }
      setGenerations((prev) => {
        const next = [generation, ...prev]
        for (const dropped of next.slice(MAX_GENERATIONS)) {
          URL.revokeObjectURL(dropped.url)
          objectUrlsRef.current.delete(dropped.url)
        }
        return next.slice(0, MAX_GENERATIONS)
      })
      return generation
    },
    [config.model, config.voiceId, currentVoice?.name]
  )

  const generate = useCallback(
    async (text: string) => {
      const content = text.trim()
      if (!content || isGenerating) return
      setIsGenerating(true)
      try {
        const blob = await synthesize(content)
        if (!blob) return
        const generation = addGeneration(content, blob)
        playUrl(generation.url, generation.key)
      } finally {
        setIsGenerating(false)
      }
    },
    [addGeneration, isGenerating, playUrl, synthesize]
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
          const blob = await synthesize(segments[index])
          if (!blob) break
          const generation = addGeneration(segments[index], blob, {
            index: index + 1,
            total: segments.length,
          })
          batchKeys.push(generation.key)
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
    [addGeneration, isGenerating, synthesize]
  )

  const cancelBatch = useCallback(() => {
    batchCancelRef.current = true
  }, [])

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
      const blob = await synthesize(content)
      if (!blob) return
      const url = URL.createObjectURL(blob)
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

  const cloneVoice = useCallback(
    async (form: FormData): Promise<boolean> => {
      try {
        await cloneUserVoice(config.model, group, form)
        toast.success(t('Voice cloning started'), {
          description: t('The voice appears here once processing finishes.'),
        })
        await loadCatalog()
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
    updateSettings,
    selectLibraryVoice,
    models,
    catalog,
    currentVoice,
    isCatalogLoading,
    isGenerating,
    generations,
    batchProgress,
    speakingKey,
    generate,
    generateBatch,
    cancelBatch,
    speak,
    playGeneration: playUrl,
    stopAudio,
    removeVoice,
    cloneVoice,
    reloadCatalog: loadCatalog,
  }
}
