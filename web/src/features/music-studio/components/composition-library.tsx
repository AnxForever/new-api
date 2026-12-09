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
import { AlertCircle, AudioLines, Music4, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import { ShimmeringText } from '@/components/ui/shimmering-text'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { isCreatorStudio } from '@/lib/creator-studio'
import { cn } from '@/lib/utils'

import { formatMusicLength } from '../constants'
import type { MusicComposition } from '../types'
import { CreatorMusicTrackRow } from './creator-music-blocks'

interface CompositionLibraryProps {
  compositions: MusicComposition[]
  selectedId: string | null
  playingId?: string | number
  autoplay: boolean
  onSelect: (id: string) => void
  onRemove: (id: string) => void
  onAutoplayChange: (checked: boolean) => void
}

function CompositionStatusLine(props: { composition: MusicComposition }) {
  const { t } = useTranslation()
  if (props.composition.status === 'loading') {
    return (
      <span className='text-muted-foreground flex items-center gap-1.5 text-xs'>
        <Spinner className='size-3' />
        <ShimmeringText
          duration={2}
          startOnView={false}
          text={t('Generating...')}
        />
      </span>
    )
  }
  if (props.composition.status === 'error') {
    return (
      <span className='text-destructive line-clamp-1 text-xs'>
        {props.composition.error || t('Generation failed')}
      </span>
    )
  }
  return (
    <span className='text-muted-foreground text-xs'>
      {formatMusicLength(props.composition.lengthMS)}
    </span>
  )
}

function CompositionLibraryList(props: {
  compositions: MusicComposition[]
  selectedId: string | null
  playingId?: string | number
  onSelect: (id: string) => void
  onRemove: (id: string) => void
}) {
  const { t } = useTranslation()
  return (
    <ScrollArea className='min-h-0 flex-1'>
      {props.compositions.length === 0 ? (
        <p className='text-muted-foreground px-3 py-4 text-xs'>
          {t('Your takes from this visit will be listed here.')}
        </p>
      ) : null}
      <ul className='space-y-1 p-2'>
        {props.compositions.map((composition, index) => {
          const selected = composition.id === props.selectedId
          const playingNow = props.playingId === composition.id
          const status = <CompositionStatusLine composition={composition} />
          const remove = (
            <Button
              aria-label={t('Remove from list')}
              className={cn(
                'berry-hover-action text-muted-foreground hover:text-destructive absolute right-1.5 size-7 rounded-full',
                isCreatorStudio ? 'top-1/2 -translate-y-1/2' : 'top-2'
              )}
              disabled={composition.status === 'loading'}
              onClick={(event) => {
                event.stopPropagation()
                props.onRemove(composition.id)
              }}
              size='icon-sm'
              type='button'
              variant='ghost'
            >
              <X className='size-3.5' />
            </Button>
          )
          if (isCreatorStudio) {
            return (
              <li
                className='group relative flex items-center pr-9'
                key={composition.id}
              >
                <CreatorMusicTrackRow
                  composition={composition}
                  onSelect={() => props.onSelect(composition.id)}
                  playing={playingNow}
                  selected={selected}
                  status={status}
                  trackNumber={index + 1}
                />
                {remove}
              </li>
            )
          }
          let badgeClass = 'bg-muted text-muted-foreground'
          if (composition.status === 'error') {
            badgeClass = 'bg-destructive/10 text-destructive'
          } else if (selected || playingNow) {
            badgeClass = 'bg-primary text-primary-foreground'
          }
          let statusIcon = <Music4 className='size-3.5' />
          if (composition.status === 'loading') {
            statusIcon = <Spinner className='size-3.5' />
          } else if (composition.status === 'error') {
            statusIcon = <AlertCircle className='size-3.5' />
          } else if (playingNow) {
            statusIcon = <AudioLines className='size-3.5 animate-pulse' />
          }
          return (
            <li className='group relative' key={composition.id}>
              <button
                aria-current={selected ? 'true' : undefined}
                className={cn(
                  'focus-visible:ring-ring/50 flex w-full items-start gap-2.5 rounded-xl border border-transparent px-3 py-2.5 pr-9 text-left transition-colors hover:bg-accent/70 focus-visible:ring-2 focus-visible:outline-none',
                  selected && 'border-primary/25 bg-accent shadow-xs'
                )}
                disabled={composition.status === 'loading'}
                onClick={() => props.onSelect(composition.id)}
                type='button'
              >
                <span
                  aria-hidden='true'
                  className={cn(
                    'mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg',
                    badgeClass
                  )}
                >
                  {statusIcon}
                </span>
                <span className='flex min-w-0 flex-1 flex-col gap-0.5'>
                  <span className='line-clamp-1 text-sm font-medium'>
                    {composition.prompt}
                  </span>
                  {status}
                </span>
              </button>
              {remove}
            </li>
          )
        })}
      </ul>
    </ScrollArea>
  )
}

export function CompositionLibraryBody(
  props: CompositionLibraryProps & { switchId?: string; hideHeading?: boolean }
) {
  const { t } = useTranslation()
  const switchId = props.switchId ?? 'music-studio-autoplay'
  return (
    <div className='flex min-h-0 flex-1 flex-col'>
      <div
        className={cn(
          'flex items-center border-b px-3 py-2.5',
          props.hideHeading ? 'justify-end' : 'justify-between'
        )}
      >
        {!props.hideHeading && (
          <h2 className='text-sm font-semibold'>{t('Compositions')}</h2>
        )}
        <div className='flex items-center gap-2'>
          <label className='text-muted-foreground text-xs' htmlFor={switchId}>
            {t('Autoplay')}
          </label>
          <Switch
            checked={props.autoplay}
            id={switchId}
            onCheckedChange={(checked) =>
              props.onAutoplayChange(checked === true)
            }
          />
        </div>
      </div>
      <CompositionLibraryList
        compositions={props.compositions}
        onRemove={props.onRemove}
        onSelect={props.onSelect}
        playingId={props.playingId}
        selectedId={props.selectedId}
      />
    </div>
  )
}

export function CompositionLibrary(props: CompositionLibraryProps) {
  return (
    <aside className='hidden w-72 shrink-0 flex-col border-l md:flex md:w-80'>
      <CompositionLibraryBody {...props} />
    </aside>
  )
}
