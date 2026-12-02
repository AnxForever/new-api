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
import { AudioPlayerButton as CreatorAudioPlayerButton } from '@/components/elevenlabs/audio-player'
import { EmptyState } from '@/components/empty-state'
import {
  AudioPlayerButton,
  AudioPlayerDuration,
  AudioPlayerProgress,
  AudioPlayerSpeed,
  AudioPlayerTime,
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
import { isCreatorStudio } from '@/lib/creator-studio'
import { formatBillingCurrencyFromUSD } from '@/lib/currency'
import { getServerErrorMessage } from '@/lib/server-error-message'
import { cn } from '@/lib/utils'

import {
  MUSIC_MODEL_OPTIONS,
  formatMusicLength,
  musicOutputExtension,
} from '../constants'
import type { MusicComposition, MusicPromptInput } from '../types'
import { CreatorMusicTransportCard } from './creator-music-blocks'

const MUSIC_MODEL_LABELS = new Map<string, string>(
  MUSIC_MODEL_OPTIONS.map((model) => [model.id, model.label])
)

interface CompositionPlayerProps {
  composition: MusicComposition | null
  pricePerSecond: number | null
  busy?: boolean
  playing: boolean
  showPlayButton?: boolean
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
  const composition = props.composition

  if (!composition) {
    if (isCreatorStudio) {
      return (
        <EmptyState
          className='min-h-0 p-2 [&_[data-slot=empty-title]]:text-xl sm:[&_[data-slot=empty-title]]:text-2xl'
          icon={Music4}
          title={t('What should we make?')}
        />
      )
    }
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
      <div
        className={cn(
          'berry-panel bg-card/90 flex w-full max-w-lg flex-col items-center rounded-2xl border text-center shadow-sm',
          isCreatorStudio ? 'gap-3 p-4' : 'gap-4 p-8'
        )}
      >
        <BarVisualizer
          aria-hidden='true'
          barCount={18}
          centerAlign
          className={cn('max-w-xs', isCreatorStudio ? 'h-12' : 'h-20')}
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
        <p
          className={cn(
            'text-muted-foreground max-w-md text-xs leading-relaxed',
            isCreatorStudio && 'min-w-0 wrap-anywhere'
          )}
        >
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
      <div
        className={cn(
          'berry-panel border-destructive/30 bg-card/90 flex w-full max-w-lg flex-col items-center rounded-2xl border text-center shadow-sm',
          isCreatorStudio ? 'gap-2.5 p-4' : 'gap-3.5 p-7'
        )}
      >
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

  return (
    <div
      className={cn(
        'flex w-full flex-col',
        isCreatorStudio
          ? 'items-center gap-3 px-2 py-3'
          : 'berry-studio-frame bg-card max-w-xl gap-6 rounded-2xl border p-6 shadow-sm sm:p-7'
      )}
    >
      <div
        className={cn(
          'flex flex-col items-center text-center',
          isCreatorStudio ? 'gap-2' : 'gap-3'
        )}
      >
        {!isCreatorStudio && (
          <div className='berry-icon-stamp-custard bg-primary/10 text-primary flex size-14 items-center justify-center rounded-2xl'>
            <Music4 className='size-6' aria-hidden='true' />
          </div>
        )}
        <p
          className={cn(
            'line-clamp-3 max-w-md text-sm leading-relaxed font-medium',
            isCreatorStudio && 'min-w-0 wrap-anywhere'
          )}
        >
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
          <div
            className={cn(
              'text-muted-foreground flex items-center justify-center gap-1 text-xs',
              isCreatorStudio && 'max-w-full min-w-0'
            )}
          >
            <span className={cn('font-mono', isCreatorStudio && 'truncate')}>
              {composition.songID}
            </span>
            <CopyButton
              aria-label={t('Copy song ID')}
              className={cn('size-6', isCreatorStudio && 'shrink-0')}
              iconClassName='size-3'
              value={composition.songID}
            />
          </div>
        ) : null}
      </div>
      {isCreatorStudio ? (
        <div className='flex items-center gap-2'>
          {props.showPlayButton && (
            <CreatorAudioPlayerButton
              item={audioItem}
              size='icon-sm'
              variant='outline'
            />
          )}
          <Button
            disabled={props.busy}
            onClick={() => props.onReusePrompt?.(composition)}
            size='sm'
            type='button'
            variant='outline'
          >
            {t('Edit')}
          </Button>
        </div>
      ) : (
        <>
          <BarVisualizer
            aria-hidden='true'
            barCount={24}
            centerAlign
            className='h-16'
            demo={props.playing}
            minHeight={16}
            state={props.playing ? 'speaking' : 'listening'}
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
            <CompositionExports composition={composition} />
          </div>
        </>
      )}
    </div>
  )
}

export function CreatorCompositionTransport({
  active,
  composition,
  playbackFailed,
}: {
  active: boolean
  composition: MusicComposition
  playbackFailed?: boolean
}) {
  if (!composition.url) return null

  return (
    <CreatorMusicTransportCard
      active={active}
      exports={<CompositionExports composition={composition} includeFullSong />}
      name={composition.prompt}
      playbackFailed={playbackFailed}
      track={{ id: composition.id, src: composition.url }}
    />
  )
}

function CompositionExports({
  composition,
  includeFullSong,
}: {
  composition: MusicComposition
  includeFullSong?: boolean
}) {
  const { t } = useTranslation()
  const [separating, setSeparating] = useState(false)

  const handleSeparateStems = async (variation: MusicStemVariation) => {
    if (!composition.url || separating) return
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

  const MenuIcon = includeFullSong ? Download : Layers
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              aria-label={includeFullSong ? t('Download') : t('Separate stems')}
              className='text-muted-foreground hover:text-foreground shrink-0'
              disabled={separating && !includeFullSong}
              size='icon-sm'
              type='button'
              variant='ghost'
            />
          }
        >
          {separating ? (
            <Loader2 className='size-4 animate-spin' aria-hidden='true' />
          ) : (
            <MenuIcon className='size-4' aria-hidden='true' />
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align='end'
          className={
            includeFullSong ? 'w-max max-w-[calc(100vw-2rem)]' : undefined
          }
        >
          {includeFullSong && (
            <>
              <DropdownMenuItem
                onClick={() => downloadComposition(composition)}
              >
                <Download className='size-4' aria-hidden='true' />
                {t('Download')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t('Separate stems')}</DropdownMenuLabel>
            {!includeFullSong && <DropdownMenuSeparator />}
            <DropdownMenuItem
              disabled={separating}
              onClick={() => void handleSeparateStems('two_stems_v1')}
            >
              {t('2 stems (Vocals + Instrumental)')}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={separating}
              onClick={() => void handleSeparateStems('six_stems_v1')}
            >
              {t('6 stems (Vocals, Drums, Bass, Guitar, Keys, Other)')}
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {!includeFullSong && (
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
      )}
    </>
  )
}
