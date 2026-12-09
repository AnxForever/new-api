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
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import type { TFunction } from 'i18next'
import {
  Copy,
  Loader2,
  Play,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Square,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Dialog } from '@/components/dialog'
import { EmptyState } from '@/components/empty-state'
import { ErrorState } from '@/components/error-state'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Toggle } from '@/components/ui/toggle'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useAudioPlayback } from '@/hooks/use-audio-playback'
import { getAvatarColorClass } from '@/lib/colors'
import { copyToClipboard } from '@/lib/copy-to-clipboard'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'

import { describeSpeechError, getUserVoiceLibrary } from '../../api'
import {
  matchesVoiceCategory,
  VOICE_STYLE_CATEGORIES,
  VOICE_USE_CASE_CATEGORIES,
  voiceSearchText,
} from '../../lib/voice/voice-categories'
import {
  formatVoiceLabels,
  shortVoiceName,
} from '../../lib/voice/voice-library-labels'
import {
  getVoiceProviderForVoice,
  isOfficialVoice,
  librarySourcesForProvider,
  OFFICIAL_VOICE_GROUP,
  THIRD_PARTY_VOICE_GROUP,
  type LibrarySource,
  type VoiceProvider,
} from '../../lib/voice/voice-model-options'
import type { VoiceCatalog, VoiceLibraryItem, VoiceOption } from '../../types'

const PAGE_SIZE = 30
const DEBOUNCE_MS = 350
const ANY = 'any'

const GENDER_ITEMS = [
  { value: ANY, labelKey: 'Any gender' },
  { value: 'female', labelKey: 'Female' },
  { value: 'male', labelKey: 'Male' },
] as const

const LANGUAGE_ITEMS = [
  { value: ANY, labelKey: 'Any language' },
  { value: 'zh', labelKey: 'Chinese' },
  { value: 'en', labelKey: 'English' },
  { value: 'ja', labelKey: 'Japanese' },
  { value: 'ko', labelKey: 'Korean' },
  { value: 'es', labelKey: 'Spanish' },
  { value: 'fr', labelKey: 'French' },
  { value: 'de', labelKey: 'German' },
] as const

// MiniMax filters by the exact label the upstream stores in `tag_list`, so
// these values must match it verbatim ("Chinese (Mandarin)", not "zh").
const MINIMAX_LANGUAGE_ITEMS = [
  { value: ANY, labelKey: 'Any language' },
  { value: 'Chinese (Mandarin)', labelKey: 'Chinese (Mandarin)' },
  { value: 'English', labelKey: 'English' },
  { value: 'Cantonese', labelKey: 'Cantonese' },
  { value: 'Japanese', labelKey: 'Japanese' },
  { value: 'Korean', labelKey: 'Korean' },
  { value: 'Spanish', labelKey: 'Spanish' },
  { value: 'Portuguese', labelKey: 'Portuguese' },
  { value: 'French', labelKey: 'French' },
  { value: 'German', labelKey: 'German' },
  { value: 'Italian', labelKey: 'Italian' },
  { value: 'Russian', labelKey: 'Russian' },
  { value: 'Indonesian', labelKey: 'Indonesian' },
  { value: 'Vietnamese', labelKey: 'Vietnamese' },
  { value: 'Thai', labelKey: 'Thai' },
  { value: 'Turkish', labelKey: 'Turkish' },
  { value: 'Hindi', labelKey: 'Hindi' },
  { value: 'Arabic', labelKey: 'Arabic' },
  { value: 'Malay', labelKey: 'Malay' },
  { value: 'Filipino', labelKey: 'Filipino' },
  { value: 'Dutch', labelKey: 'Dutch' },
  { value: 'Polish', labelKey: 'Polish' },
  { value: 'Ukrainian', labelKey: 'Ukrainian' },
  { value: 'Romanian', labelKey: 'Romanian' },
] as const

const CAPCUT_LANGUAGE_ITEMS = [
  { value: ANY, labelKey: 'Any language' },
  { value: 'zh', labelKey: 'Chinese' },
  { value: 'en', labelKey: 'English' },
  { value: 'vi', labelKey: 'Vietnamese' },
  { value: 'id', labelKey: 'Indonesian' },
  { value: 'ja', labelKey: 'Japanese' },
  { value: 'ko', labelKey: 'Korean' },
  { value: 'pt', labelKey: 'Portuguese' },
  { value: 'es', labelKey: 'Spanish' },
  { value: 'th', labelKey: 'Thai' },
] as const

// CapCut expects title-cased gender values; the shared library uses lowercase.
const CAPCUT_GENDER_ITEMS = [
  { value: ANY, labelKey: 'Any gender' },
  { value: 'Female', labelKey: 'Female' },
  { value: 'Male', labelKey: 'Male' },
] as const

// Quiet neutral chips: outlined at rest, inverted when chosen.
const CATEGORY_CHIP_CLASS =
  'bg-background text-muted-foreground hover:text-foreground aria-pressed:border-foreground aria-pressed:bg-foreground aria-pressed:text-background aria-pressed:hover:bg-foreground/90 aria-pressed:hover:text-background h-8 shrink-0 rounded-full border px-3.5'

const LIBRARY_STALE_MS = 60 * 60 * 1000
const LIBRARY_GC_MS = 4 * 60 * 60 * 1000

interface LibraryQueryParams {
  sessionId: string
  model: string
  group: string
  source: LibrarySource
  search?: string
  gender?: string
  language?: string
}

function apiSourceFor(
  source: LibrarySource
): 'default' | 'shared' | 'minimax' | 'capcut' {
  // The official and catalog tabs both read the adapter's `default` list and
  // split it by the `official` flag in the browser.
  if (source === 'official' || source === 'catalog' || source === 'default') {
    return 'default'
  }
  return source
}

function libraryQueryKey(params: LibraryQueryParams) {
  return [
    'voice-library',
    params.sessionId,
    params.model,
    params.group,
    apiSourceFor(params.source),
    params.search ?? '',
    params.gender,
    params.language,
  ] as const
}

function fetchLibraryPage(
  params: LibraryQueryParams,
  page: number,
  signal?: AbortSignal
) {
  return getUserVoiceLibrary(
    {
      model: params.model,
      group: params.group,
      source: apiSourceFor(params.source),
      search: params.search,
      gender: params.gender,
      language: params.language,
      page,
      pageSize: PAGE_SIZE,
    },
    signal
  )
}

interface VoiceLibraryContentProps {
  model: string
  group: string
  provider?: VoiceProvider
  officialProvider?: VoiceCatalog['official_provider']
  catalogVoices?: VoiceOption[]
  onSelect: (voice: VoiceLibraryItem) => void
}

type VoiceLibraryDialogProps = VoiceLibraryContentProps &
  (
    | {
        presentation?: 'dialog'
        open: boolean
        onOpenChange: (open: boolean) => void
      }
    | {
        presentation: 'workspace'
        ownerOnly?: boolean
        catalogLoading?: boolean
        catalogError?: boolean
        onRetryCatalog?: () => void
      }
  )

function labelLine(item: VoiceLibraryItem, t: TFunction): string {
  return formatVoiceLabels(item.labels, t)
}

// An id copied from elevenlabs.io ("Copy ID") is 20 letters and digits.
const PASTED_VOICE_ID = /^[A-Za-z0-9]{16,40}$/

function isChineseVoice(item: VoiceLibraryItem): boolean {
  const language = (item.labels?.language ?? '').toLowerCase()
  return (
    language.startsWith('zh') ||
    language === 'chinese' ||
    /（中文|（粤语|台湾腔/.test(item.name)
  )
}

/** "Evan · 男声 · 温暖可信" has a Chinese summary; its English upstream
 * description adds nothing a Chinese beginner can read. */
function hasCuratedName(item: VoiceLibraryItem): boolean {
  return item.name.includes(' · ')
}

/** Community authors write long English blurbs; the translated labels line
 * below already says gender, age, accent and language. Only a description a
 * Chinese reader can use is worth the space on a phone. */
function showDescription(item: VoiceLibraryItem): boolean {
  if (!item.description || hasCuratedName(item)) return false
  return /[\u4e00-\u9fff]/.test(item.description)
}

// The studio already holds the site catalog (presets + visible clones). Reuse
// it for the catalog tab so the library never offers a voice the current group
// cannot synthesize.
function catalogLibraryItem(voice: VoiceOption): VoiceLibraryItem {
  return {
    voice_id: voice.voice_id,
    name: voice.name,
    labels: voice.labels,
    source: 'catalog',
    provider: voice.provider,
    official: voice.official === true,
    verification_required: voice.verification_required === true,
  }
}

export function VoiceLibraryDialog(props: VoiceLibraryDialogProps) {
  const {
    model,
    group,
    provider = 'elevenlabs',
    catalogVoices = [],
    onSelect,
  } = props
  const workspace = props.presentation === 'workspace'
  const [fishDetected, setFishDetected] = useState(
    props.officialProvider === 'fish'
  )
  const fishMode = fishDetected || props.officialProvider === 'fish'
  const open = workspace || props.open
  const onOpenChange = workspace ? undefined : props.onOpenChange
  const ownerOnly = workspace && props.ownerOnly === true
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const sessionId = useAuthStore(
    (state) => state.auth.session?.sid ?? 'anonymous'
  )
  const availableSources = useMemo(() => {
    if (ownerOnly) return ['catalog'] satisfies LibrarySource[]
    const sources = librarySourcesForProvider(provider)
    // Show only what the selected group can actually synthesize. The official
    // route accepts account voices; the third-party route accepts the Vibi
    // catalog; the smart route accepts both.
    if (group === OFFICIAL_VOICE_GROUP) {
      return sources.filter((item) => item === 'official' || item === 'shared')
    }
    if (group === THIRD_PARTY_VOICE_GROUP) {
      return sources.filter(
        (item) => item === 'catalog' || item === 'minimax' || item === 'capcut'
      )
    }
    return sources
  }, [group, ownerOnly, provider])
  const defaultSource = availableSources[0] ?? 'default'
  const [source, setSource] = useState<LibrarySource>(() => defaultSource)
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [gender, setGender] = useState<string>(ANY)
  const [language, setLanguage] = useState<string>(ANY)
  const [style, setStyle] = useState<string>(ANY)
  const [useCase, setUseCase] = useState<string>(ANY)
  const [error, setError] = useState('')
  const [pastedId, setPastedId] = useState('')
  const searchInput = useRef<HTMLInputElement>(null)
  const { playback, play, stop: stopPreview } = useAudioPlayback()

  const sourceLabels: Record<LibrarySource, string> = {
    official: fishMode ? 'Fish Audio site voices' : 'Official voices',
    shared: fishMode
      ? 'Fish Audio public voice library'
      : 'ElevenLabs community library',
    default: fishMode ? 'Fish Audio site voices' : 'ElevenLabs premade',
    catalog: 'Site voices',
    minimax: 'MiniMax system voices',
    capcut: 'CapCut voices',
  }

  useEffect(() => {
    if (availableSources.includes(source)) return
    setSource(defaultSource)
    setSearch('')
    setQuery('')
    setGender(ANY)
    setLanguage(ANY)
    setStyle(ANY)
    setUseCase(ANY)
  }, [availableSources, defaultSource, source])

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [search])

  // Premade voices arrive as one small catalog; search it locally instead of
  // fetching the same upstream list for every search term. Both the shared and
  // MiniMax endpoints accept a server-side search.
  const localCatalog =
    source === 'default' || source === 'official' || source === 'catalog'
  const styleCategory = VOICE_STYLE_CATEGORIES.find((item) => item.id === style)
  const useCaseCategory = VOICE_USE_CASE_CATEGORIES.find(
    (item) => item.id === useCase
  )
  // The library API has no style or use-case filter, so a chosen category
  // travels as a search keyword next to whatever the person typed.
  const librarySearch = localCatalog
    ? ''
    : [query, styleCategory?.query, useCaseCategory?.query]
        .filter(Boolean)
        .join(' ')
  const libraryGender = !localCatalog && gender !== ANY ? gender : undefined
  const libraryLanguage =
    !localCatalog && language !== ANY ? language : undefined
  // Lists held in the browser (official, premade and site voices) are small,
  // so their filters run locally. The owner's own list has no filters.
  const localFilters = localCatalog && !ownerOnly
  const queryKey = useMemo(
    () =>
      libraryQueryKey({
        sessionId,
        model,
        group,
        source,
        search: librarySearch,
        gender: libraryGender,
        language: libraryLanguage,
      }),
    [
      sessionId,
      model,
      group,
      source,
      librarySearch,
      libraryGender,
      libraryLanguage,
    ]
  )
  const library = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam, signal }) =>
      fetchLibraryPage(
        {
          sessionId,
          model,
          group,
          source,
          search: librarySearch,
          gender: libraryGender,
          language: libraryLanguage,
        },
        pageParam,
        signal
      ),
    initialPageParam: 0,
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? lastPage.page + 1 : undefined,
    enabled:
      open &&
      Boolean(model) &&
      availableSources.includes(source) &&
      source !== 'catalog',
    staleTime: LIBRARY_STALE_MS,
    gcTime: LIBRARY_GC_MS,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })

  useEffect(() => {
    const firstPage = library.data?.pages[0]
    if (!firstPage && props.officialProvider !== 'fish') return
    setFishDetected(
      props.officialProvider === 'fish' ||
        firstPage?.provider === 'fish' ||
        firstPage?.voices.some((voice) => voice.provider === 'fish') === true
    )
  }, [library.data, props.officialProvider])

  // Warm the official list as soon as the dialog opens instead of waiting for
  // the user to switch tabs.
  useEffect(() => {
    if (
      !model ||
      sessionId === 'anonymous' ||
      !availableSources.includes('official')
    ) {
      return
    }
    const params: LibraryQueryParams = {
      sessionId,
      model,
      group,
      source: 'official',
      search: '',
    }
    void queryClient.prefetchInfiniteQuery({
      queryKey: libraryQueryKey(params),
      queryFn: ({ pageParam, signal }) =>
        fetchLibraryPage(params, pageParam, signal),
      initialPageParam: 0,
      staleTime: LIBRARY_STALE_MS,
      gcTime: LIBRARY_GC_MS,
    })
  }, [availableSources, group, model, queryClient, sessionId])

  // MiniMax system voices are the fast native catalog behind the same
  // provider as cloned voices; warm its first page when the dialog opens.
  useEffect(() => {
    if (
      !open ||
      !model ||
      sessionId === 'anonymous' ||
      !availableSources.includes('minimax')
    ) {
      return
    }
    const params: LibraryQueryParams = {
      sessionId,
      model,
      group,
      source: 'minimax',
      search: '',
    }
    void queryClient.prefetchInfiniteQuery({
      queryKey: libraryQueryKey(params),
      queryFn: ({ pageParam, signal }) =>
        fetchLibraryPage(params, pageParam, signal),
      initialPageParam: 0,
      staleTime: LIBRARY_STALE_MS,
      gcTime: LIBRARY_GC_MS,
    })
  }, [availableSources, group, model, open, queryClient, sessionId])

  // CapCut voices are an upstream library like the other two; warm it too.
  useEffect(() => {
    if (
      !open ||
      !model ||
      sessionId === 'anonymous' ||
      !availableSources.includes('capcut')
    ) {
      return
    }
    const params: LibraryQueryParams = {
      sessionId,
      model,
      group,
      source: 'capcut',
      search: '',
    }
    void queryClient.prefetchInfiniteQuery({
      queryKey: libraryQueryKey(params),
      queryFn: ({ pageParam, signal }) =>
        fetchLibraryPage(params, pageParam, signal),
      initialPageParam: 0,
      staleTime: LIBRARY_STALE_MS,
      gcTime: LIBRARY_GC_MS,
    })
  }, [availableSources, group, model, open, queryClient, sessionId])
  const voices = useMemo(() => {
    const items =
      source === 'catalog'
        ? catalogVoices
            .filter((voice) => {
              if (
                ownerOnly &&
                (voice.source !== 'cloned' || !voice.owned_by_me)
              ) {
                return false
              }
              if (ownerOnly) {
                return getVoiceProviderForVoice(voice, provider) === provider
              }
              return (
                (getVoiceProviderForVoice(voice) ?? 'elevenlabs') === provider
              )
            })
            .map(catalogLibraryItem)
        : (library.data?.pages.flatMap((page) => page.voices) ?? []).filter(
            (item) => item.provider !== 'fish' || item.licensed === true
          )
    const unique = [
      ...new Map(items.map((item) => [item.voice_id, item])).values(),
    ]
    const term = search.trim().toLocaleLowerCase()
    let scoped = unique
    if (source === 'official') {
      scoped = unique.filter(isOfficialVoice)
    } else if (source === 'catalog' && !ownerOnly) {
      scoped = unique.filter((item) => !isOfficialVoice(item))
    }
    if (localFilters && gender !== ANY) {
      scoped = scoped.filter(
        (item) => (item.labels?.gender ?? '').toLowerCase() === gender
      )
    }
    if (localFilters && language !== ANY) {
      scoped = scoped.filter((item) =>
        language === 'zh'
          ? isChineseVoice(item)
          : (item.labels?.language ?? '').toLowerCase().startsWith(language)
      )
    }
    if (localFilters && (styleCategory || useCaseCategory)) {
      scoped = scoped.filter(
        (item) =>
          matchesVoiceCategory(item, styleCategory) &&
          matchesVoiceCategory(item, useCaseCategory)
      )
    }
    if (localCatalog) {
      // Chinese voices first, curated names before raw account names: the
      // people browsing here are Chinese RP players.
      scoped = [...scoped].sort(
        (a, b) =>
          Number(isChineseVoice(b)) - Number(isChineseVoice(a)) ||
          Number(hasCuratedName(b)) - Number(hasCuratedName(a))
      )
    }
    if (!localCatalog || !term) return scoped
    return scoped.filter((item) => voiceSearchText(item).includes(term))
  }, [
    catalogVoices,
    gender,
    language,
    library.data,
    localCatalog,
    localFilters,
    ownerOnly,
    provider,
    source,
    search,
    styleCategory,
    useCaseCategory,
  ])
  const catalogLoading =
    workspace && source === 'catalog' && props.catalogLoading
  const catalogError = workspace && source === 'catalog' && props.catalogError
  const searchPending = workspace && !localCatalog && query !== search.trim()
  // The picker keeps its tinted notes; the full-page library reads calmer
  // with quiet neutral ones that do not compete with the voice cards.
  const bannerClass = workspace
    ? 'bg-muted/50 text-muted-foreground rounded-xl border text-xs leading-relaxed'
    : 'rounded-lg bg-emerald-50 text-xs leading-relaxed text-emerald-800 dark:bg-emerald-300/10 dark:text-emerald-200'
  // Every voice in these tabs is official, so the per-card tag only repeats
  // the banner above them.
  const officialTab = source === 'official' || source === 'shared'
  const gallery = workspace && !ownerOnly
  const loading = library.isFetching || catalogLoading || searchPending
  const visibleVoices = searchPending ? [] : voices
  const canFilter = !localCatalog || localFilters
  const hasFilters = canFilter && (gender !== ANY || language !== ANY)
  const hasCategories = style !== ANY || useCase !== ANY
  const hasCriteria = Boolean(search.trim()) || hasFilters || hasCategories
  const showEmpty =
    !loading &&
    !error &&
    !catalogError &&
    !library.isError &&
    visibleVoices.length === 0
  const catalogById = ownerOnly
    ? new Map(catalogVoices.map((voice) => [voice.voice_id, voice]))
    : undefined

  useEffect(() => {
    stopPreview()
  }, [
    open,
    model,
    group,
    source,
    search,
    gender,
    language,
    style,
    useCase,
    stopPreview,
  ])

  useEffect(() => {
    if (!open) return
    return () => {
      void queryClient.cancelQueries({ queryKey, exact: true })
    }
  }, [open, queryClient, queryKey])

  useEffect(() => {
    let current = true
    setError('')
    if (library.error) {
      void describeSpeechError(library.error).then((message) => {
        if (current) setError(message)
      })
    }
    return () => {
      current = false
    }
  }, [library.error])

  const previewUrl = (item: VoiceLibraryItem) => {
    if (!item.preview_proxied) return item.preview_url
    const params = new URLSearchParams({
      model,
      group,
      source: item.source === 'capcut' ? 'capcut' : 'fish',
      voice_id: item.voice_id,
    })
    if (params.get('source') === 'fish') {
      if (item.labels?.language) params.set('language', item.labels.language)
    }
    return `/api/user/voices/preview?${params.toString()}`
  }

  const togglePreview = (item: VoiceLibraryItem) => {
    const url = previewUrl(item)
    if (!url) return
    if (playback.key === item.voice_id && playback.status !== 'error') {
      stopPreview()
      return
    }
    play(url, item.voice_id)
  }

  // The ID on an official or community voice is exactly the `voice` value the
  // API expects, so people can copy it and paste it into a client or share it.
  const copyVoiceId = async (item: VoiceLibraryItem) => {
    const copied = await copyToClipboard(item.voice_id)
    if (copied) toast.success(t('Voice ID copied'))
    else toast.error(t('Could not copy the voice ID'))
  }

  const handleSelect = (item: VoiceLibraryItem) => {
    stopPreview()
    onSelect({
      ...item,
      name: shortVoiceName(item.name),
      official:
        isOfficialVoice(item) || source === 'official' || source === 'shared',
    })
    onOpenChange?.(false)
  }

  const pastedVoiceId = pastedId.trim()
  const pastedIdValid = PASTED_VOICE_ID.test(pastedVoiceId)
  const applyPastedId = () => {
    if (!pastedIdValid) return
    stopPreview()
    onSelect({
      voice_id: pastedVoiceId,
      name: t('ElevenLabs voice {{id}}', { id: pastedVoiceId.slice(0, 6) }),
      source: 'library',
      provider: 'elevenlabs',
      official: true,
    })
    setPastedId('')
    onOpenChange?.(false)
  }

  const changeSource = (next: LibrarySource) => {
    if (next === source) return
    stopPreview()
    // Language values differ per source (codes vs upstream labels), so a
    // selection made in one tab must not leak into another.
    setGender(ANY)
    // The community library opens on its trending list, which is mostly
    // English and Hindi; the people browsing here want Chinese voices first.
    setLanguage(next === 'shared' ? 'zh' : ANY)
    setSource(next)
  }

  const clearSearch = () => {
    setSearch('')
    setQuery('')
    searchInput.current?.focus()
  }

  const clearCategories = () => {
    setGender(ANY)
    setLanguage(ANY)
    setStyle(ANY)
    setUseCase(ANY)
  }

  const clearCriteria = () => {
    clearSearch()
    clearCategories()
  }

  let languageItems:
    | typeof LANGUAGE_ITEMS
    | typeof MINIMAX_LANGUAGE_ITEMS
    | typeof CAPCUT_LANGUAGE_ITEMS = LANGUAGE_ITEMS
  if (source === 'minimax') languageItems = MINIMAX_LANGUAGE_ITEMS
  else if (source === 'capcut') languageItems = CAPCUT_LANGUAGE_ITEMS
  const genderItems = source === 'capcut' ? CAPCUT_GENDER_ITEMS : GENDER_ITEMS
  const chineseLanguage = source === 'minimax' ? 'Chinese (Mandarin)' : 'zh'
  // Style and use-case keywords describe the ElevenLabs libraries and the
  // curated site names; MiniMax and CapCut name their voices differently.
  const showStyleChips = source !== 'minimax' && source !== 'capcut'
  const categoryGroups = [
    {
      labelKey: 'Voice style',
      items: VOICE_STYLE_CATEGORIES,
      value: style,
      onChange: setStyle,
    },
    {
      labelKey: 'Use case',
      items: VOICE_USE_CASE_CATEGORIES,
      value: useCase,
      onChange: setUseCase,
    },
  ]

  // One tap narrows the gallery without opening Filters. The chips write the
  // same gender and language state the Filters panel reads, so each control
  // shows the other's choice and "Clear all filters" resets both.
  const categoryChips = gallery ? (
    <div
      role='group'
      aria-label={t('Voice categories')}
      className='no-scrollbar -mx-1 flex items-center gap-2 overflow-x-auto px-1 py-1 @3xl:flex-wrap @3xl:overflow-visible'
    >
      <Toggle
        size='sm'
        className={CATEGORY_CHIP_CLASS}
        pressed={!hasCategories && gender === ANY && language === ANY}
        onPressedChange={(pressed) => {
          if (pressed) clearCategories()
        }}
      >
        {t('All')}
      </Toggle>
      <ToggleGroup
        aria-label={t('Gender')}
        className='shrink-0'
        size='sm'
        spacing={1}
        value={gender === ANY ? [] : [gender]}
        onValueChange={(values) => setGender(values[0] ?? ANY)}
      >
        {genderItems
          .filter((item) => item.value !== ANY)
          .map((item) => (
            <ToggleGroupItem
              key={item.value}
              value={item.value}
              className={CATEGORY_CHIP_CLASS}
            >
              {t(item.labelKey)}
            </ToggleGroupItem>
          ))}
      </ToggleGroup>
      <ToggleGroup
        aria-label={t('Language')}
        className='shrink-0'
        size='sm'
        spacing={1}
        value={language === chineseLanguage ? [chineseLanguage] : []}
        onValueChange={(values) => setLanguage(values[0] ?? ANY)}
      >
        <ToggleGroupItem
          value={chineseLanguage}
          className={CATEGORY_CHIP_CLASS}
        >
          {t('Chinese')}
        </ToggleGroupItem>
      </ToggleGroup>
      {showStyleChips
        ? categoryGroups.map((category) => (
            <div
              key={category.labelKey}
              className='flex shrink-0 items-center gap-2'
            >
              <span aria-hidden='true' className='bg-border h-4 w-px' />
              <ToggleGroup
                aria-label={t(category.labelKey)}
                size='sm'
                spacing={1}
                value={category.value === ANY ? [] : [category.value]}
                onValueChange={(values) => category.onChange(values[0] ?? ANY)}
              >
                {category.items.map((item) => (
                  <ToggleGroupItem
                    key={item.id}
                    value={item.id}
                    className={CATEGORY_CHIP_CLASS}
                  >
                    {t(item.labelKey)}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </div>
          ))
        : null}
    </div>
  ) : null

  const sourceControls = (
    <>
      {availableSources.length > 1 ? (
        <div
          className={cn(
            'bg-muted/40 flex flex-wrap rounded-lg border p-0.5',
            workspace && 'w-fit max-w-full gap-0.5'
          )}
        >
          {availableSources.map((value) => (
            <button
              aria-pressed={source === value}
              className={cn(
                'focus-visible:ring-ring rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2',
                workspace && 'min-h-8',
                source === value
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              )}
              key={value}
              type='button'
              onClick={() => changeSource(value)}
            >
              {t(sourceLabels[value])}
            </button>
          ))}
        </div>
      ) : null}
      {availableSources.length === 1 && !ownerOnly ? (
        <span className='text-muted-foreground px-2 py-1 text-xs'>
          {t(sourceLabels[source])}
        </span>
      ) : null}
    </>
  )

  const filterControls = canFilter ? (
    <div
      className={cn(
        'flex flex-wrap items-center gap-2',
        workspace && 'grid grid-cols-1 gap-2'
      )}
    >
      <Select
        items={genderItems.map((item) => ({
          value: item.value,
          label: t(item.labelKey),
        }))}
        value={gender}
        onValueChange={(value) => value && setGender(value)}
      >
        <SelectTrigger
          size='sm'
          aria-label={t('Gender')}
          className={workspace ? 'w-full' : 'w-36'}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {genderItems.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {t(item.labelKey)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        items={languageItems.map((item) => ({
          value: item.value,
          label: t(item.labelKey),
        }))}
        value={language}
        onValueChange={(value) => value && setLanguage(value)}
      >
        <SelectTrigger
          size='sm'
          aria-label={t('Language')}
          className={workspace ? 'w-full' : 'w-40'}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {languageItems.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {t(item.labelKey)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  ) : null

  const content = (
    <>
      {workspace ? (
        <>
          <div className='flex min-w-0 items-center gap-2'>
            <InputGroup className='h-10 flex-1 rounded-xl'>
              <InputGroupAddon>
                <Search aria-hidden='true' />
              </InputGroupAddon>
              <InputGroupInput
                ref={searchInput}
                aria-label={t('Search voices...')}
                maxLength={100}
                placeholder={t('Search voices...')}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
              {search ? (
                <InputGroupAddon align='inline-end'>
                  <InputGroupButton
                    size='icon-sm'
                    aria-label={t('Clear search')}
                    onClick={clearSearch}
                  >
                    <X aria-hidden='true' />
                  </InputGroupButton>
                </InputGroupAddon>
              ) : null}
            </InputGroup>
            {filterControls ? (
              <Popover>
                <PopoverTrigger
                  render={
                    <Button
                      variant='outline'
                      className='h-10 shrink-0 rounded-xl'
                    />
                  }
                >
                  <SlidersHorizontal aria-hidden='true' />
                  {t('Filters')}
                  {hasFilters ? (
                    <span
                      aria-hidden='true'
                      className='bg-primary size-1.5 rounded-full'
                    />
                  ) : null}
                </PopoverTrigger>
                <PopoverContent
                  align='end'
                  aria-label={t('Filters')}
                  className='max-w-[calc(100vw-2rem)]'
                >
                  {filterControls}
                  {hasFilters ? (
                    <Button
                      variant='ghost'
                      size='sm'
                      onClick={() => {
                        setGender(ANY)
                        setLanguage(ANY)
                      }}
                    >
                      {t('Clear filters')}
                    </Button>
                  ) : null}
                </PopoverContent>
              </Popover>
            ) : null}
          </div>
          {sourceControls}
        </>
      ) : (
        <div className='flex flex-wrap items-center gap-2'>
          {sourceControls}
          <div className='relative min-w-48 flex-1'>
            <Search className='text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2' />
            <Input
              aria-label={t('Search voices...')}
              className='h-8 pl-8'
              maxLength={100}
              placeholder={t('Search voices...')}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        </div>
      )}

      {source === 'official' ? (
        <p className={cn(bannerClass, 'px-3 py-2')}>
          {group === OFFICIAL_VOICE_GROUP
            ? t(
                'Official voices are billed at the official rate and support tags such as [whispers] and [laughs].'
              )
            : t(
                'Official voices run on the paid official channel, support [whispers] and [laughs] tags, and are billed at the official rate. In the smart group they route to the official engine automatically, so you do not need to switch groups.'
              )}
        </p>
      ) : null}

      {source === 'shared' && !fishMode ? (
        <div className={cn(bannerClass, 'space-y-2 px-3 py-2')}>
          <p>
            {t(
              'Thousands of voices shared on ElevenLabs. They play on the official engine at the same price as other official voices; voices whose author charges extra show their markup and switch the model automatically.'
            )}
          </p>
          <div className='flex flex-wrap items-center gap-2'>
            <Input
              aria-label={t('Paste a voice ID from elevenlabs.io')}
              className='bg-background h-8 min-w-0 flex-1 basis-56 text-xs'
              maxLength={40}
              placeholder={t('Paste a voice ID from elevenlabs.io')}
              value={pastedId}
              onChange={(event) => setPastedId(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') applyPastedId()
              }}
            />
            <Button size='sm' disabled={!pastedIdValid} onClick={applyPastedId}>
              {t('Use this ID')}
            </Button>
          </div>
        </div>
      ) : null}

      {source === 'shared' && fishMode ? (
        <p className={cn(bannerClass, 'px-3 py-2')}>
          {t(
            'Browse licensed public voices from Fish Audio. Previews are generated through our official channel at the official rate.'
          )}
        </p>
      ) : null}

      {source === 'official' && fishMode ? (
        <p className={cn(bannerClass, 'px-3 py-2')}>
          {t(
            'These site voices are ready on the Fish official channel. Public Fish voices are in the Fish Audio public voice library tab.'
          )}
        </p>
      ) : null}

      {!workspace ? filterControls : null}
      {categoryChips}

      <div
        aria-busy={loading}
        className={cn(
          'space-y-2',
          workspace && ownerOnly && 'space-y-0 divide-y rounded-xl border',
          workspace &&
            !ownerOnly &&
            'grid gap-3 space-y-0 @2xl:grid-cols-2 @5xl:grid-cols-3'
        )}
      >
        {visibleVoices.map((item) => {
          const ownedVoice = catalogById?.get(item.voice_id)
          let statusLabel: string | undefined
          if (ownedVoice?.status === 'processing') statusLabel = t('Processing')
          if (ownedVoice?.status === 'stowed') statusLabel = t('Stowed')
          if (ownedVoice?.status === 'failed') statusLabel = t('Failed')
          const active =
            playback.key === item.voice_id &&
            (playback.status === 'loading' || playback.status === 'playing')
          const failed =
            playback.key === item.voice_id && playback.status === 'error'
          let previewLabel = t('Preview voice: {{name}}', { name: item.name })
          let previewIcon = <Play className='size-4' />
          if (active) {
            previewLabel = t('Stop preview: {{name}}', { name: item.name })
            previewIcon =
              playback.status === 'loading' ? (
                <Loader2 className='size-4 animate-spin' />
              ) : (
                <Square className='size-4' />
              )
          } else if (failed) {
            previewLabel = t('Retry preview: {{name}}', { name: item.name })
            previewIcon = <RotateCcw className='size-4' />
          }
          return (
            <div
              aria-label={item.name}
              role='group'
              className={cn(
                'flex items-start gap-3 p-3 transition-colors',
                (!workspace || !ownerOnly) && 'rounded-xl border',
                workspace && 'flex-wrap items-center gap-2',
                gallery &&
                  'group/voice bg-card hover:border-foreground/20 min-h-24 items-center gap-3 rounded-2xl p-4 hover:shadow-sm',
                active && 'border-primary/40 bg-primary/5'
              )}
              key={item.voice_id}
            >
              <div className={cn('min-w-0 flex-1', workspace && 'basis-24')}>
                <p className='flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm font-medium'>
                  <span className='min-w-0 break-words' title={item.name}>
                    {shortVoiceName(item.name)}
                  </span>
                  {statusLabel ? (
                    <span className='text-muted-foreground text-xs'>
                      {statusLabel}
                    </span>
                  ) : null}
                  {ownedVoice?.visibility === 'private' ? (
                    <span className='text-muted-foreground text-xs'>
                      {t('Private')}
                    </span>
                  ) : null}
                  {(isOfficialVoice(item) || officialTab) &&
                  !(workspace && officialTab) ? (
                    <span
                      className={cn(
                        'shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium',
                        workspace
                          ? 'text-muted-foreground border'
                          : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300'
                      )}
                    >
                      {t('Official · emotion tags')}
                    </span>
                  ) : null}
                  {item.commercial && item.provider !== 'fish' ? (
                    <span
                      title={t(
                        'This library voice charges {{rate}}× the normal price. Choosing it switches the model automatically.',
                        { rate: item.commercial_rate ?? 3 }
                      )}
                      className='shrink-0 rounded bg-violet-100 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:bg-violet-400/15 dark:text-violet-300'
                    >
                      {t('{{rate}}× price', {
                        rate: item.commercial_rate ?? 3,
                      })}
                    </span>
                  ) : null}
                  {item.verification_required ? (
                    <span
                      title={t(
                        'The official provider requires this voice to be verified before it can speak. Only the voice owner can complete it on elevenlabs.io.'
                      )}
                      className='shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:bg-amber-400/15 dark:text-amber-300'
                    >
                      {t('Needs verification')}
                    </span>
                  ) : null}
                </p>
                {showDescription(item) ? (
                  <p className='text-muted-foreground mt-0.5 line-clamp-2 text-xs'>
                    {item.description}
                  </p>
                ) : null}
                {labelLine(item, t) ? (
                  <p className='text-muted-foreground mt-1 text-xs'>
                    {labelLine(item, t)}
                  </p>
                ) : null}
                {active ? (
                  <p role='status' className='text-primary mt-1 text-xs'>
                    {playback.status === 'loading'
                      ? t('Loading preview...')
                      : t('Playing preview')}
                  </p>
                ) : null}
                {failed ? (
                  <p role='status' className='text-destructive mt-1 text-xs'>
                    {t(
                      'Preview unavailable. Try again or choose another voice.'
                    )}
                  </p>
                ) : null}
              </div>
              {gallery ? (
                <Button
                  aria-label={previewLabel}
                  aria-pressed={active}
                  disabled={!item.preview_url && !item.preview_proxied}
                  variant='ghost'
                  className={cn(
                    'order-first size-12 shrink-0 rounded-full text-base font-semibold',
                    getAvatarColorClass(item.name)
                  )}
                  onClick={() => togglePreview(item)}
                >
                  {active || failed ? (
                    previewIcon
                  ) : (
                    <>
                      <span
                        aria-hidden='true'
                        className='group-focus-within/voice:hidden group-hover/voice:hidden'
                      >
                        {[...item.name.trim()][0]?.toUpperCase() ?? '·'}
                      </span>
                      <Play
                        aria-hidden='true'
                        className='hidden size-4 group-focus-within/voice:block group-hover/voice:block'
                      />
                    </>
                  )}
                </Button>
              ) : null}
              {!workspace ? (
                <Button
                  aria-label={previewLabel}
                  aria-pressed={active}
                  disabled={!item.preview_url && !item.preview_proxied}
                  size='icon'
                  variant='ghost'
                  onClick={() => togglePreview(item)}
                >
                  {previewIcon}
                </Button>
              ) : null}
              {source === 'official' || source === 'shared' || ownerOnly ? (
                <Button
                  aria-label={t('Copy voice ID')}
                  title={t('Copy voice ID for API calls')}
                  size={workspace ? 'icon-sm' : 'icon'}
                  variant='ghost'
                  onClick={() => void copyVoiceId(item)}
                >
                  <Copy className='size-4' />
                </Button>
              ) : null}
              <Button
                size='sm'
                variant={workspace ? 'outline' : 'default'}
                className={workspace ? 'rounded-full px-4' : undefined}
                disabled={
                  workspace &&
                  Boolean(statusLabel || item.verification_required)
                }
                onClick={() => handleSelect(item)}
              >
                {t('Use')}
              </Button>
            </div>
          )
        })}

        {loading ? (
          <div
            role={workspace ? 'status' : undefined}
            className='text-muted-foreground col-span-full flex items-center justify-center gap-2 py-6 text-sm'
          >
            <Loader2 aria-hidden='true' className='size-4 animate-spin' />
            {t('Loading...')}
          </div>
        ) : null}

        {!loading && error ? (
          <div className='text-muted-foreground col-span-full flex flex-col items-center gap-2 rounded-xl border border-dashed p-6 text-center text-sm'>
            <span>{error}</span>
            <Button
              size='sm'
              variant='outline'
              onClick={() => {
                if (library.isFetchNextPageError) void library.fetchNextPage()
                else void library.refetch()
              }}
            >
              {t('Retry')}
            </Button>
          </div>
        ) : null}

        {!loading && catalogError ? (
          <div className='col-span-full'>
            <ErrorState onRetry={props.onRetryCatalog} />
          </div>
        ) : null}

        {showEmpty && workspace ? (
          <div className='col-span-full'>
            <EmptyState
              icon={Search}
              title={
                hasCriteria
                  ? t('No matching voices.')
                  : t('No voices available for this model.')
              }
              bordered={!ownerOnly}
              className='min-h-36'
              action={
                hasCriteria ? (
                  <Button size='sm' variant='outline' onClick={clearCriteria}>
                    {t('Clear all filters')}
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : null}

        {showEmpty && !workspace ? (
          <p className='text-muted-foreground col-span-full rounded-xl border border-dashed p-6 text-center text-sm'>
            {t('No matching voices.')}
          </p>
        ) : null}

        {!loading && !error && library.hasNextPage ? (
          <div className='col-span-full flex justify-center pt-1'>
            <Button
              size='sm'
              variant='outline'
              onClick={() => void library.fetchNextPage()}
            >
              {t('Load more')}
            </Button>
          </div>
        ) : null}
      </div>
    </>
  )

  if (props.presentation === 'workspace') {
    return <div className='@container space-y-3'>{content}</div>
  }

  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => {
        if (!next) stopPreview()
        props.onOpenChange(next)
      }}
      title={t('Voice library')}
      description={t(
        'Preview official and site voices, then use one in the studio.'
      )}
      contentClassName='sm:max-w-2xl'
      bodyClassName='space-y-3'
      footer={
        <Button variant='outline' onClick={() => props.onOpenChange(false)}>
          {t('Close')}
        </Button>
      }
    >
      {content}
    </Dialog>
  )
}
