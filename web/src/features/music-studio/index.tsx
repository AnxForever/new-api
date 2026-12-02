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
import { ListMusic, Music4 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import {
  AudioPlayerProvider as CreatorAudioPlayerProvider,
  useAudioPlayer as useCreatorAudioPlayer,
} from '@/components/elevenlabs/audio-player'
import {
  AudioPlayerProvider,
  type AudioPlayerItem,
  useAudioPlayer,
} from '@/components/ui/audio-player'
import { Button } from '@/components/ui/button'
import {
  Sheet,
  SheetContent,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  createMusicWithMeta,
  type MusicCompositionPlan,
} from '@/features/voice-tools/api'
import { isCreatorStudio } from '@/lib/creator-studio'
import { formatBillingCurrencyFromUSD } from '@/lib/currency'
import { getServerErrorMessage } from '@/lib/server-error-message'

import {
  CompositionLibrary,
  CompositionLibraryBody,
} from './components/composition-library'
import { CompositionPlanEditor } from './components/composition-plan-editor'
import {
  CompositionPlayer,
  CreatorCompositionTransport,
} from './components/composition-player'
import { MusicPromptBar } from './components/music-prompt-bar'
import { StemSeparationDialog } from './components/stem-separation-dialog'
import { useMusicPricePerSecond } from './hooks/use-music-price-per-second'
import type { MusicComposition, MusicPromptInput } from './types'

function createCompositionId(): string {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `music-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

interface MusicStudioPageProps {
  activeItemId?: string | number
  isPlaying: boolean
  playbackFailed?: boolean
  playItem: (item: AudioPlayerItem) => void
  stop: () => void
}

function MusicStudioPage({
  activeItemId,
  isPlaying,
  playbackFailed,
  playItem,
  stop,
}: MusicStudioPageProps) {
  const { t } = useTranslation()
  const [view, setView] = useState<'create' | 'history'>('create')
  const [compositions, setCompositions] = useState<MusicComposition[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [autoplay, setAutoplay] = useState(true)
  const [busy, setBusy] = useState(false)
  const [planning, setPlanning] = useState(false)
  const [plan, setPlan] = useState<MusicCompositionPlan | null>(null)
  const [respectSectionsDurations, setRespectSectionsDurations] = useState(true)
  const planButtonRef = useRef<HTMLButtonElement>(null)
  const [mobileLibraryOpen, setMobileLibraryOpen] = useState(false)
  const [draft, setDraft] = useState<{
    input: MusicPromptInput
    version: number
  } | null>(null)
  const pricePerSecond = useMusicPricePerSecond()
  // Every take's blob URL is tracked here so leaving the page reclaims them.
  const audioUrlsRef = useRef<string[]>([])
  const mountedRef = useRef(true)
  const autoplayRef = useRef(autoplay)
  autoplayRef.current = autoplay

  useEffect(() => {
    mountedRef.current = true
    const urls = audioUrlsRef.current
    return () => {
      mountedRef.current = false
      for (const url of urls) URL.revokeObjectURL(url)
    }
  }, [])

  const selected = compositions.find((item) => item.id === selectedId) ?? null
  const active = compositions.find((item) => item.id === activeItemId)

  const updatePlan = useCallback((next: MusicCompositionPlan | null) => {
    setPlan(next)
    if (isCreatorStudio && next) setView('create')
  }, [])

  const selectComposition = (id: string) => {
    setSelectedId(id)
    setMobileLibraryOpen(false)
    if (isCreatorStudio) setView('create')
    const item = compositions.find((candidate) => candidate.id === id)
    if (autoplay && item?.status === 'complete' && item.url) {
      playItem({ id: item.id, src: item.url })
    }
  }

  const reusePrompt = (input: MusicPromptInput) => {
    setDraft((prev) => ({ input, version: (prev?.version ?? 0) + 1 }))
  }

  const generate = async (input: MusicPromptInput) => {
    const id = createCompositionId()
    const pending: MusicComposition = {
      id,
      prompt: input.prompt,
      lengthMS: input.lengthMS,
      modelID: input.modelID,
      instrumental: input.instrumental,
      outputFormat: input.outputFormat,
      seed: input.seed,
      storeForInpainting: input.storeForInpainting,
      signWithC2PA: input.signWithC2PA,
      respectSectionsDurations: input.respectSectionsDurations,
      compositionPlan: input.compositionPlan,
      createdAt: Date.now(),
      status: 'loading',
    }
    setCompositions((prev) => [pending, ...prev])
    setSelectedId(id)
    setBusy(true)
    if (isCreatorStudio) setView('create')
    try {
      const requestBody = input.compositionPlan
        ? {
            composition_plan: input.compositionPlan,
            model_id: input.modelID,
            respect_sections_durations: input.respectSectionsDurations,
            seed: input.seed,
            store_for_inpainting: input.storeForInpainting,
            sign_with_c2pa: input.signWithC2PA,
            output_format:
              input.outputFormat !== 'mp3_44100_128'
                ? input.outputFormat
                : undefined,
          }
        : {
            prompt: input.prompt,
            music_length_ms: input.lengthMS,
            force_instrumental: input.instrumental,
            model_id: input.modelID,
            seed: input.seed,
            store_for_inpainting: input.storeForInpainting,
            sign_with_c2pa: input.signWithC2PA,
            output_format:
              input.outputFormat !== 'mp3_44100_128'
                ? input.outputFormat
                : undefined,
          }
      const { blob, songID } = await createMusicWithMeta(requestBody, 'user')
      if (!mountedRef.current) return
      const url = URL.createObjectURL(blob)
      audioUrlsRef.current.push(url)
      const finished: MusicComposition = {
        ...pending,
        status: 'complete',
        url,
        songID,
      }
      setCompositions((prev) =>
        prev.map((item) => (item.id === id ? finished : item))
      )
      if (autoplayRef.current) playItem({ id, src: url })
      toast.success(t('Music generated'))
    } catch (error) {
      if (!mountedRef.current) return
      const message = getServerErrorMessage(error, t('Generation failed'))
      setCompositions((prev) =>
        prev.map((item) =>
          item.id === id
            ? { ...item, status: 'error' as const, error: message }
            : item
        )
      )
      toast.error(message)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const removeComposition = (id: string) => {
    const item = compositions.find((candidate) => candidate.id === id)
    if (item?.status === 'loading') return
    if (activeItemId === id) {
      stop()
    }
    if (item?.url) {
      URL.revokeObjectURL(item.url)
      audioUrlsRef.current = audioUrlsRef.current.filter(
        (url) => url !== item.url
      )
    }
    setCompositions((prev) => {
      const next = prev.filter((candidate) => candidate.id !== id)
      setSelectedId((current) => {
        if (current !== id) return current
        return next[0]?.id ?? null
      })
      return next
    })
  }

  const playerProps = {
    busy,
    composition: selected,
    onRetry: (input: MusicPromptInput) => void generate(input),
    onReusePrompt: reusePrompt,
    playing: isPlaying && activeItemId === selectedId,
    pricePerSecond,
  }
  const libraryProps = {
    autoplay,
    compositions,
    onAutoplayChange: setAutoplay,
    onRemove: removeComposition,
    onSelect: selectComposition,
    playingId: isPlaying ? activeItemId : undefined,
    selectedId,
  }
  const composer = (
    <>
      <MusicPromptBar
        busy={busy}
        draft={draft?.input}
        draftVersion={draft?.version}
        onPlanChange={updatePlan}
        onPlanningChange={setPlanning}
        onRespectSectionsDurationsChange={setRespectSectionsDurations}
        onSubmit={(input) => void generate(input)}
        plan={plan}
        planButtonRef={planButtonRef}
        planning={planning}
        pricePerSecond={pricePerSecond}
        respectSectionsDurations={respectSectionsDurations}
      />
      <p className='text-muted-foreground mt-2 text-center text-xs'>
        {pricePerSecond != null
          ? t(
              'Each take is billed for its committed length ({{price}} per second).',
              {
                price: formatBillingCurrencyFromUSD(pricePerSecond),
              }
            )
          : t('Each take is billed for its committed length.')}
      </p>
    </>
  )

  if (isCreatorStudio) {
    const selectedTake = selected?.status === 'complete' ? selected : undefined
    const transport = (isPlaying ? active : undefined) ?? selectedTake ?? active
    return (
      <div className='flex h-full min-h-0 flex-col'>
        <Tabs
          className='min-h-0 flex-1 gap-0'
          onValueChange={(next) => {
            if (next === 'create' || next === 'history') setView(next)
          }}
          value={view}
        >
          <header className='shrink-0 px-4 pt-3 sm:px-6 lg:pt-[clamp(2.5rem,9svh,5.5rem)]'>
            <div className='mx-auto w-full max-w-6xl border-b'>
              <div className='flex items-center justify-between gap-2 pb-2'>
                <h1 className='text-lg font-medium tracking-tight sm:text-2xl'>
                  {t('Music')}
                </h1>
                <StemSeparationDialog />
              </div>
              <TabsList className='gap-1 px-0' variant='line'>
                <TabsTrigger className='px-2.5' value='create'>
                  {t('Generate')}
                </TabsTrigger>
                <TabsTrigger className='px-2.5' value='history'>
                  {t('History')}
                </TabsTrigger>
              </TabsList>
            </div>
          </header>
          <TabsContent
            value='create'
            className='flex min-h-0 flex-col overflow-y-auto overscroll-contain px-4 py-4 sm:px-6'
          >
            <div
              className={
                plan
                  ? 'mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-4'
                  : 'm-auto flex w-full max-w-3xl shrink-0 justify-center'
              }
            >
              {(!plan || selected) && (
                <CompositionPlayer
                  {...playerProps}
                  showPlayButton={transport?.id !== selectedId}
                />
              )}
              {plan && (
                <CompositionPlanEditor
                  disabled={busy || planning}
                  onChange={setPlan}
                  onClear={() => {
                    setPlan(null)
                    planButtonRef.current?.focus()
                  }}
                  onRespectSectionsDurationsChange={setRespectSectionsDurations}
                  plan={plan}
                  respectSectionsDurations={respectSectionsDurations}
                  workspace
                />
              )}
            </div>
          </TabsContent>
          <TabsContent
            value='history'
            className='flex min-h-0 flex-col px-4 sm:px-6'
          >
            <div className='mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col'>
              <CompositionLibraryBody {...libraryProps} hideHeading />
            </div>
          </TabsContent>
        </Tabs>
        <footer className='bg-background shrink-0 px-4 pt-2 pb-3 sm:px-6'>
          <div className='mx-auto flex w-full max-w-3xl flex-col'>
            {transport?.url && (
              <CreatorCompositionTransport
                active={transport.id === activeItemId}
                composition={transport}
                playbackFailed={transport.id === activeItemId && playbackFailed}
              />
            )}
            {composer}
          </div>
        </footer>
      </div>
    )
  }

  return (
    <div className='flex h-full min-h-0 flex-col'>
      <div className='flex min-h-0 flex-1'>
        <section className='relative flex min-w-0 flex-1 flex-col'>
          <header className='bg-card/50 flex items-center justify-between gap-3 border-b px-5 py-3.5 backdrop-blur-sm'>
            <div className='flex min-w-0 items-center gap-3'>
              <div className='berry-icon-stamp bg-primary/10 text-primary flex size-10 shrink-0 items-center justify-center rounded-xl'>
                <Music4 className='size-5' aria-hidden='true' />
              </div>
              <div className='min-w-0'>
                <h1 className='text-base font-semibold tracking-tight'>
                  {t('Music Studio')}
                </h1>
                <p className='text-muted-foreground truncate text-xs'>
                  {t(
                    'Create full tracks from a description, billed per second from your quota.'
                  )}
                </p>
              </div>
            </div>
            <div className='flex shrink-0 items-center gap-2'>
              <StemSeparationDialog />
              <Sheet
                open={mobileLibraryOpen}
                onOpenChange={setMobileLibraryOpen}
              >
                <SheetTrigger
                  render={
                    <Button
                      className='shrink-0 md:hidden'
                      size='sm'
                      type='button'
                      variant='outline'
                    />
                  }
                >
                  <ListMusic className='size-4' aria-hidden='true' />
                  <span>{t('Compositions')}</span>
                  {compositions.length > 0 ? (
                    <span className='text-muted-foreground tabular-nums'>
                      ({compositions.length})
                    </span>
                  ) : null}
                </SheetTrigger>
                <SheetContent className='gap-0 p-0 pt-10' side='right'>
                  <SheetTitle className='sr-only'>
                    {t('Compositions')}
                  </SheetTitle>
                  <CompositionLibraryBody
                    {...libraryProps}
                    switchId='music-studio-autoplay-mobile'
                  />
                </SheetContent>
              </Sheet>
            </div>
          </header>
          <div className='relative flex flex-1 items-center justify-center overflow-y-auto px-4 py-6 sm:px-6'>
            <div
              aria-hidden='true'
              className='berry-paper-dots fade-y pointer-events-none absolute inset-0 -z-10 opacity-70'
            />
            <CompositionPlayer {...playerProps} />
          </div>
        </section>
        <CompositionLibrary {...libraryProps} />
      </div>
      <footer className='bg-background/80 border-t px-4 pt-3 pb-4 backdrop-blur-sm'>
        <div className='mx-auto w-full max-w-3xl'>{composer}</div>
      </footer>
    </div>
  )
}

function GatewayMusicStudioPage() {
  const player = useAudioPlayer()
  return (
    <MusicStudioPage
      activeItemId={player.activeItem?.id}
      isPlaying={player.isPlaying}
      playItem={player.playItem}
      stop={player.stop}
    />
  )
}

function CreatorMusicStudioPage() {
  const player = useCreatorAudioPlayer()
  return (
    <MusicStudioPage
      activeItemId={player.activeItem?.id}
      isPlaying={player.isPlaying}
      playbackFailed={Boolean(player.error || player.playbackFailed)}
      playItem={(item) => void player.play(item)}
      stop={() => void player.setActiveItem(null)}
    />
  )
}

export function MusicStudio() {
  if (isCreatorStudio) {
    return (
      <CreatorAudioPlayerProvider>
        <CreatorMusicStudioPage />
      </CreatorAudioPlayerProvider>
    )
  }
  return (
    <AudioPlayerProvider>
      <GatewayMusicStudioPage />
    </AudioPlayerProvider>
  )
}
