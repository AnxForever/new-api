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
import { ArrowRight, Mic, WandSparkles } from 'lucide-react'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import { StaticWaveform } from '@/components/ui/waveform'
import { cn } from '@/lib/utils'

import { cloneVoice, voiceDesign } from './catalog'
import { CreatorToolLink } from './tool-link'
import { useCreatorDestinationEnabled } from './use-creator-navigation'
import { CreatorOrb } from './visuals'

const CARD =
  'group focus-visible:outline-ring relative isolate flex min-h-72 flex-col overflow-hidden rounded-[1.75rem] p-6 outline-none transition-[transform,box-shadow] duration-300 ease-out hover:-translate-y-0.5 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-solid motion-reduce:transition-none motion-reduce:hover:translate-y-0 sm:p-8'
const EYEBROW =
  'inline-flex w-fit items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium tracking-wide'
const TITLE = 'mt-5 text-2xl font-semibold tracking-tight sm:text-[1.875rem]'
const CTA =
  'inline-flex shrink-0 items-center gap-2 rounded-full px-4 py-2 text-sm font-medium transition-transform duration-300 group-hover:translate-x-0.5 motion-reduce:transition-none'
const EDGE_FADE =
  '[mask-image:linear-gradient(90deg,transparent,#000_18%,#000_82%,transparent)]'

// The two ways to make a voice, side by side and large enough to read as the
// page's main choice: an ink card for cloning a recording, a paper card for
// describing a voice in words.
export function CreateVoiceShowcase(props: { className?: string }) {
  const { t } = useTranslation()
  const id = useId()
  const isToolEnabled = useCreatorDestinationEnabled()
  const designEnabled = isToolEnabled(voiceDesign)

  return (
    <div
      className={cn(
        'anx-rise grid gap-4',
        designEnabled && 'md:grid-cols-[1.08fr_1fr]',
        props.className
      )}
    >
      <CreatorToolLink
        destination={cloneVoice}
        aria-labelledby={`${id}-clone-cta`}
        aria-describedby={`${id}-clone-title ${id}-clone-description`}
        className={cn(
          CARD,
          'bg-neutral-950 text-white hover:shadow-[0_24px_48px_-24px_rgb(0_0_0/0.55)] dark:ring-1 dark:ring-white/10'
        )}
      >
        <span className={cn(EYEBROW, 'bg-white/10 text-white/75')}>
          <Mic aria-hidden='true' className='size-3' />
          {t('From a recording')}
        </span>
        <span id={`${id}-clone-title`} className={TITLE}>
          {t('Instant Voice Cloning')}
        </span>
        <span
          id={`${id}-clone-description`}
          className='mt-2 max-w-sm text-sm leading-relaxed text-white/60'
        >
          {t('Upload a short audio sample or record one here.')}
        </span>
        <span
          aria-hidden='true'
          className='relative my-6 flex flex-1 items-center justify-center'
        >
          <StaticWaveform
            bars={72}
            seed={18}
            height={88}
            barWidth={3}
            barGap={3}
            barColor='#ffffff'
            className={cn(
              'w-full opacity-30 transition-opacity duration-500 group-hover:opacity-55',
              EDGE_FADE
            )}
          />
          <span className='absolute grid size-14 place-items-center rounded-full bg-white text-neutral-950 shadow-[0_0_0_10px_rgb(255_255_255/0.08)] transition-transform duration-300 group-hover:scale-105 motion-reduce:transition-none'>
            <Mic className='size-5' />
          </span>
        </span>
        <span className='flex flex-wrap items-center justify-between gap-3'>
          <span className='text-xs text-white/50'>
            {t('1–2 minutes of speech, ready in seconds')}
          </span>
          <span
            id={`${id}-clone-cta`}
            className={cn(CTA, 'bg-white text-neutral-950')}
          >
            {t('Clone a voice')}
            <ArrowRight aria-hidden='true' className='size-4' />
          </span>
        </span>
      </CreatorToolLink>

      {designEnabled ? (
        <CreatorToolLink
          destination={voiceDesign}
          aria-labelledby={`${id}-design-cta`}
          aria-describedby={`${id}-design-title ${id}-design-description`}
          className={cn(
            CARD,
            'bg-muted/70 text-foreground hover:shadow-[0_24px_48px_-28px_rgb(0_0_0/0.25)] dark:bg-muted/40'
          )}
        >
          <CreatorOrb
            className='pointer-events-none absolute -top-6 -right-6 size-36 opacity-90 transition-transform duration-500 group-hover:scale-105 motion-reduce:transition-none sm:size-44'
            size={176}
          />
          <span
            className={cn(EYEBROW, 'bg-background/80 text-muted-foreground')}
          >
            <WandSparkles aria-hidden='true' className='size-3' />
            {t('From a description')}
          </span>
          <span id={`${id}-design-title`} className={TITLE}>
            {t('Voice Design')}
          </span>
          <span
            id={`${id}-design-description`}
            className='text-muted-foreground mt-2 max-w-sm text-sm leading-relaxed'
          >
            {t(
              'Describe a voice in words, listen to three previews, then save the one you like to the official account.'
            )}
          </span>
          <span aria-hidden='true' className='my-6 flex flex-1 items-center'>
            <span className='bg-background w-full rounded-2xl border px-4 py-3.5 text-sm leading-relaxed shadow-xs transition-shadow duration-300 group-hover:shadow-sm'>
              <span className='text-muted-foreground'>
                {t(
                  'A gentle young man who talks softly late at night, warm and a little teasing'
                )}
              </span>
              <span className='bg-foreground ms-0.5 inline-block h-4 w-px translate-y-0.5 animate-pulse motion-reduce:animate-none' />
            </span>
          </span>
          <span className='flex flex-wrap items-center justify-between gap-3'>
            <span className='text-muted-foreground text-xs'>
              {t('Three previews to choose from')}
            </span>
            <span
              id={`${id}-design-cta`}
              className={cn(CTA, 'bg-foreground text-background')}
            >
              {t('Describe a voice')}
              <ArrowRight aria-hidden='true' className='size-4' />
            </span>
          </span>
        </CreatorToolLink>
      ) : null}
    </div>
  )
}
