/*!
 * Adapted from ElevenLabs UI Music Player 01 and 02 at
 * 1909af6b522dc97f2ec8f49230be2e9a1a7f6e7e.
 * https://github.com/elevenlabs/ui/tree/1909af6b522dc97f2ec8f49230be2e9a1a7f6e7e/apps/www/registry/elevenlabs-ui/blocks
 *
 * MIT License
 * Copyright (c) 2025 Eleven Labs Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { type ReactNode, useId } from 'react'
import { useTranslation } from 'react-i18next'

import {
  AudioPlayerButton,
  AudioPlayerDuration,
  AudioPlayerProgress,
  AudioPlayerSpeed,
  AudioPlayerTime,
} from '@/components/elevenlabs/audio-player'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'
import { cn } from '@/lib/utils'

import type { MusicComposition } from '../types'

// Music Player 01's number and play affordance are independent of selection.
export function CreatorMusicTrackRow({
  composition,
  onSelect,
  playing,
  selected,
  status,
  trackNumber,
}: {
  composition: MusicComposition
  onSelect: () => void
  playing: boolean
  selected: boolean
  status: ReactNode
  trackNumber: number
}) {
  const { i18n } = useTranslation()
  const nameId = useId()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const playable = composition.status === 'complete' && composition.url

  return (
    <div className='group/song relative flex min-w-0 flex-1 items-center gap-1'>
      <div className='relative flex w-9 shrink-0 items-center justify-center'>
        {!playing && (
          <span
            aria-hidden='true'
            className={cn(
              'text-muted-foreground pointer-events-none absolute text-sm tabular-nums',
              playable &&
                'hidden group-focus-within/song:invisible group-hover/song:invisible [@media(hover:hover)]:block'
            )}
          >
            {formatNumber(trackNumber, locale)}
          </span>
        )}
        {playable && (
          <AudioPlayerButton
            aria-describedby={nameId}
            className={cn(
              'size-9',
              !playing &&
                '[@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-focus-within/song:opacity-100 [@media(hover:hover)]:group-hover/song:opacity-100'
            )}
            item={{ id: composition.id, src: playable }}
            size='icon-sm'
            variant='ghost'
          />
        )}
      </div>
      <Button
        aria-current={selected ? 'true' : undefined}
        className='h-10 min-w-0 flex-1 justify-start px-3 font-normal sm:h-9 sm:px-2'
        disabled={composition.status === 'loading'}
        onClick={onSelect}
        size='sm'
        type='button'
        variant={selected ? 'secondary' : 'ghost'}
      >
        <span className='flex w-full min-w-0 items-center justify-between gap-3'>
          <span id={nameId} className='truncate text-left text-sm'>
            {composition.prompt}
          </span>
          <span className='max-w-2/5 shrink-0 truncate'>{status}</span>
        </span>
      </Button>
    </div>
  )
}

export function CreatorMusicTransportCard({
  active,
  exports,
  name,
  playbackFailed,
  track,
}: {
  active: boolean
  exports: ReactNode
  name: string
  playbackFailed?: boolean
  track: { id: string; src: string }
}) {
  const { t } = useTranslation()
  return (
    <Card className='mb-2 w-full overflow-hidden p-2.5 sm:p-3'>
      <div className='flex flex-col gap-1.5 sm:gap-2'>
        <div className='flex items-center justify-between gap-2'>
          <h3 className='min-w-0 truncate text-sm font-semibold sm:text-base'>
            {name}
          </h3>
          <div className='flex shrink-0 items-center gap-1'>
            <AudioPlayerSpeed size='icon-sm' />
            {exports}
          </div>
        </div>
        <div className='flex items-center gap-3'>
          <AudioPlayerButton
            variant='outline'
            size='default'
            className='size-9 shrink-0 sm:size-10'
            item={track}
          />
          <div className='flex min-w-0 flex-1 items-center gap-2'>
            {active ? (
              <>
                <AudioPlayerTime className='text-xs tabular-nums' />
                <AudioPlayerProgress className='min-w-0 flex-1' />
                <AudioPlayerDuration className='text-xs tabular-nums' />
              </>
            ) : (
              <>
                <span className='text-muted-foreground text-xs tabular-nums'>
                  0:00
                </span>
                <span
                  className='bg-muted h-1 flex-1 rounded-full'
                  aria-hidden='true'
                />
                <span className='text-muted-foreground text-xs tabular-nums'>
                  --:--
                </span>
              </>
            )}
          </div>
        </div>
        {playbackFailed && (
          <p className='text-destructive text-xs' role='alert'>
            {t('Audio playback failed')}
          </p>
        )}
      </div>
    </Card>
  )
}
