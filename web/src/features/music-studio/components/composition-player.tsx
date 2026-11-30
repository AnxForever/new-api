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
import {
  AlertCircle,
  Download,
  Layers,
  Loader2,
  Music4,
  RotateCcw,
} from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { CopyButton } from '@/components/copy-button'
import { EmptyState } from '@/components/empty-state'
import {
  AudioPlayerButton,
  AudioPlayerDuration,
  AudioPlayerProgress,
  AudioPlayerSpeed,
  AudioPlayerTime,
  useAudioPlayer,
} from '@/components/ui/audio-player'
import { Badge } from '@/components/ui/badge'
import { BarVisualizer } from '@/components/ui/bar-visualizer'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { ShimmeringText } from '@/components/ui/shimmering-text'
import { ScrollingWaveform } from '@/components/ui/waveform'
import {
  separateMusicStems,
  type MusicStemVariation,
} from '@/features/voice-tools/api'
import { formatBillingCurrencyFromUSD } from '@/lib/currency'
import { getServerErrorMessage } from '@/lib/server-error-message'

import {
  MUSIC_MODEL_OPTIONS,
  formatMusicLength,
  musicOutputExtension,
} from '../constants'
import type { MusicComposition, MusicPromptInput } from '../types'

const MUSIC_MODEL_LABELS = new Map<string, string>(
  MUSIC_MODEL_OPTIONS.map((model) => [model.id, model.label])
)

interface CompositionPlayerProps {
  composition: MusicComposition | null
  pricePerSecond: number | null
  busy?: boolean
  onRetry?: (input: MusicPromptInput) => void
  onReusePrompt?: (input: MusicPromptInput) => void
}

function downloadComposition(composition: MusicComposition) {
  if (!composition.url) return
  const link = document.createElement('a')
  link.href = composition.url
  const ext = musicOutputExtension(composition.outputFormat)
  link.download = `music-${composition.id}.${ext}`
  link.click()
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function CompositionPlayer(props: CompositionPlayerProps) {
  const { t } = useTranslation()
  const { isItemActive, isPlaying } = useAudioPlayer()
  const [separating, setSeparating] = useState(false)
  const composition = props.composition

  if (!composition) {
    return (
      <div className='berry-panel bg-card/85 flex w-full max-w-lg flex-col items-center gap-5 rounded-2xl border p-8 shadow-sm'>
        <EmptyState
          className='min-h-0'
          description={t(
            'Describe a track below. Finished takes appear in the list on the right.'
          )}
          icon={Music4}
          title={t('What should we make?')}
        />
        <div className='w-full max-w-sm opacity-60' aria-hidden='true'>
          <ScrollingWaveform
            barCount={44}
            barGap={3}
            barRadius={2}
            barWidth={3}
            fadeEdges
            height={42}
            speed={22}
          />
        </div>
      </div>
    )
  }

  if (composition.status === 'loading') {
    return (
      <div className='berry-panel bg-card/90 flex w-full max-w-lg flex-col items-center gap-4 rounded-2xl border p-8 text-center shadow-sm'>
        <BarVisualizer
          aria-hidden='true'
          barCount={18}
          centerAlign
          className='h-20 max-w-xs'
          demo
          state='thinking'
        />
        <p className='text-sm font-medium'>
          <ShimmeringText
            duration={2.2}
            startOnView={false}
            text={t('Generating, this can take a minute or two...')}
          />
        </p>
        <p className='text-muted-foreground max-w-md text-xs leading-relaxed'>
          {composition.prompt}
        </p>
      </div>
    )
  }

  if (composition.status === 'error' || !composition.url) {
    const promptInput: MusicPromptInput = {
      prompt: composition.prompt,
      lengthMS: composition.lengthMS,
      modelID: composition.modelID,
      instrumental: composition.instrumental,
      outputFormat: composition.outputFormat,
      seed: composition.seed,
      storeForInpainting: composition.storeForInpainting,
      signWithC2PA: composition.signWithC2PA,
      respectSectionsDurations: composition.respectSectionsDurations,
      compositionPlan: composition.compositionPlan,
    }
    return (
      <div className='berry-panel border-destructive/30 bg-card/90 flex w-full max-w-lg flex-col items-center gap-3.5 rounded-2xl border p-7 text-center shadow-sm'>
        <div className='bg-destructive/10 text-destructive flex size-12 items-center justify-center rounded-2xl'>
          <AlertCircle className='size-6' aria-hidden='true' />
        </div>
        <p className='text-destructive text-sm font-medium'>
          {composition.error || t('Generation failed')}
        </p>
        <p className='text-muted-foreground text-xs leading-relaxed'>
          {t('No quota was spent. Try again from the prompt bar below.')}
        </p>
        <div className='mt-1 flex flex-wrap items-center justify-center gap-2'>
          {props.onRetry ? (
            <Button
              disabled={props.busy}
              onClick={() => props.onRetry?.(promptInput)}
              size='sm'
              type='button'
              variant='default'
            >
              <RotateCcw className='size-3.5' aria-hidden='true' />
              {t('Retry')}
            </Button>
          ) : null}
          {props.onReusePrompt ? (
            <Button
              disabled={props.busy}
              onClick={() => props.onReusePrompt?.(promptInput)}
              size='sm'
              type='button'
              variant='outline'
            >
              {t('Edit')}
            </Button>
          ) : null}
        </div>
      </div>
    )
  }

  const estimate =
    props.pricePerSecond != null
      ? props.pricePerSecond * (composition.lengthMS / 1000)
      : null
  const audioItem = { id: composition.id, src: composition.url }
  const activePlaying = isItemActive(composition.id) && isPlaying

  const handleSeparateStems = async (variation: MusicStemVariation) => {
    if (!composition?.url || separating) return
    setSeparating(true)
    try {
      const response = await fetch(composition.url)
      const audioBlob = await response.blob()
      const ext = musicOutputExtension(composition.outputFormat)
      const zipBlob = await separateMusicStems({
        file: audioBlob,
        filename: `music-${composition.id}.${ext}`,
        stem_variation_id: variation,
      })
      const suffix = variation === 'two_stems_v1' ? '2stems' : '6stems'
      downloadBlob(zipBlob, `music-${composition.id}-${suffix}.zip`)
      toast.success(t('Stems archive ready'))
    } catch (error) {
      toast.error(getServerErrorMessage(error, t('Stem separation failed')))
    } finally {
      setSeparating(false)
    }
  }

  return (
    <div className='berry-studio-frame bg-card flex w-full max-w-xl flex-col gap-6 rounded-2xl border p-6 shadow-sm sm:p-7'>
      <div className='flex flex-col items-center gap-3 text-center'>
        <div className='berry-icon-stamp-custard bg-primary/10 text-primary flex size-14 items-center justify-center rounded-2xl'>
          <Music4 className='size-6' aria-hidden='true' />
        </div>
        <p className='line-clamp-3 max-w-md text-sm leading-relaxed font-medium'>
          {composition.prompt}
        </p>
        <div className='flex flex-wrap items-center justify-center gap-1.5'>
          <Badge variant='secondary' className='tabular-nums'>
            {formatMusicLength(composition.lengthMS)}
          </Badge>
          <Badge variant='outline'>
            {MUSIC_MODEL_LABELS.get(composition.modelID) ?? composition.modelID}
          </Badge>
          {composition.instrumental ? (
            <Badge variant='secondary'>{t('Instrumental')}</Badge>
          ) : null}
          {estimate != null ? (
            <Badge variant='outline' className='tabular-nums'>
              {formatBillingCurrencyFromUSD(estimate)}
            </Badge>
          ) : null}
        </div>
        {composition.songID ? (
          <div className='text-muted-foreground flex items-center justify-center gap-1 text-xs'>
            <span className='font-mono'>{composition.songID}</span>
            <CopyButton
              aria-label={t('Copy song ID')}
              className='size-6'
              iconClassName='size-3'
              value={composition.songID}
            />
          </div>
        ) : null}
      </div>
      <BarVisualizer
        aria-hidden='true'
        barCount={24}
        centerAlign
        className='h-16'
        demo={activePlaying}
        minHeight={16}
        state={activePlaying ? 'speaking' : 'listening'}
      />
      <div className='bg-muted/40 flex items-center gap-2.5 rounded-2xl border px-3.5 py-3'>
        <AudioPlayerButton
          className='size-11 shrink-0 rounded-full'
          item={audioItem}
          pauseLabel={t('Pause')}
          playLabel={t('Play')}
        />
        <div className='flex min-w-0 flex-1 items-center gap-2'>
          <AudioPlayerTime item={audioItem} />
          <AudioPlayerProgress item={audioItem} />
          <AudioPlayerDuration item={audioItem} />
        </div>
        <AudioPlayerSpeed
          label={t('Playback speed')}
          normalLabel={t('Normal')}
        />
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                aria-label={t('Separate stems')}
                className='text-muted-foreground hover:text-foreground shrink-0'
                disabled={separating}
                size='icon-sm'
                type='button'
                variant='ghost'
              />
            }
          >
            {separating ? (
              <Loader2 className='size-4 animate-spin' aria-hidden='true' />
            ) : (
              <Layers className='size-4' aria-hidden='true' />
            )}
          </DropdownMenuTrigger>
          <DropdownMenuContent align='end'>
            <DropdownMenuGroup>
              <DropdownMenuLabel>{t('Separate stems')}</DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => void handleSeparateStems('two_stems_v1')}
              >
                {t('2 stems (Vocals + Instrumental)')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => void handleSeparateStems('six_stems_v1')}
              >
                {t('6 stems (Vocals, Drums, Bass, Guitar, Keys, Other)')}
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button
          aria-label={t('Download')}
          className='text-muted-foreground hover:text-foreground shrink-0'
          onClick={() => downloadComposition(composition)}
          size='icon-sm'
          type='button'
          variant='ghost'
        >
          <Download className='size-4' aria-hidden='true' />
        </Button>
      </div>
    </div>
  )
}
