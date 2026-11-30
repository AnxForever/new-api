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
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { AudioPlayerProvider, useAudioPlayer } from '@/components/ui/audio-player'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/sheet'
import { createMusicWithMeta } from '@/features/voice-tools/api'
import { formatBillingCurrencyFromUSD } from '@/lib/currency'
import { getServerErrorMessage } from '@/lib/server-error-message'

import {
  CompositionLibrary,
  CompositionLibraryBody,
} from './components/composition-library'
import { CompositionPlayer } from './components/composition-player'
import { MusicPromptBar } from './components/music-prompt-bar'
import { StemSeparationDialog } from './components/stem-separation-dialog'
import { useMusicPricePerSecond } from './hooks/use-music-price-per-second'
import type { MusicComposition, MusicPromptInput } from './types'

function createCompositionId(): string {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `music-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function MusicStudioPage() {
  const { t } = useTranslation()
  const [compositions, setCompositions] = useState<MusicComposition[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [autoplay, setAutoplay] = useState(true)
  const [busy, setBusy] = useState(false)
  const [mobileLibraryOpen, setMobileLibraryOpen] = useState(false)
  const [draft, setDraft] = useState<{
    input: MusicPromptInput
    version: number
  } | null>(null)
  const pricePerSecond = useMusicPricePerSecond()
  const { activeItem, playItem, stop } = useAudioPlayer()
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

  const selected =
    compositions.find((item) => item.id === selectedId) ?? null

  const selectComposition = (id: string) => {
    setSelectedId(id)
    setMobileLibraryOpen(false)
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
    if (activeItem?.id === id) {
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
              <Sheet open={mobileLibraryOpen} onOpenChange={setMobileLibraryOpen}>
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
                <SheetContent
                  className='gap-0 p-0 pt-10'
                  side='right'
                >
                  <CompositionLibraryBody
                    autoplay={autoplay}
                    compositions={compositions}
                    onAutoplayChange={setAutoplay}
                    onRemove={removeComposition}
                    onSelect={selectComposition}
                    selectedId={selectedId}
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
            <CompositionPlayer
              busy={busy}
              composition={selected}
              onRetry={(input) => void generate(input)}
              onReusePrompt={reusePrompt}
              pricePerSecond={pricePerSecond}
            />
          </div>
        </section>
        <CompositionLibrary
          autoplay={autoplay}
          compositions={compositions}
          onAutoplayChange={setAutoplay}
          onRemove={removeComposition}
          onSelect={selectComposition}
          selectedId={selectedId}
        />
      </div>
      <footer className='bg-background/80 border-t px-4 pt-3 pb-4 backdrop-blur-sm'>
        <div className='mx-auto w-full max-w-3xl'>
          <MusicPromptBar
            busy={busy}
            draft={draft?.input}
            draftVersion={draft?.version}
            onSubmit={(input) => void generate(input)}
            pricePerSecond={pricePerSecond}
          />
          <p className='text-muted-foreground mt-2 text-center text-xs'>
            {pricePerSecond != null
              ? t('Each take is billed for its committed length ({{price}} per second).', {
                  price: formatBillingCurrencyFromUSD(pricePerSecond),
                })
              : t('Each take is billed for its committed length.')}
          </p>
        </div>
      </footer>
    </div>
  )
}

export function MusicStudio() {
  return (
    <AudioPlayerProvider>
      <MusicStudioPage />
    </AudioPlayerProvider>
  )
}
