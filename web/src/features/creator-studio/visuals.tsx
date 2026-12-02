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
import { useReducedMotion } from 'motion/react'
import {
  lazy,
  Suspense,
  useId,
  type ComponentType,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'

import { Matrix, type Frame } from '@/components/elevenlabs/matrix'
import { cn } from '@/lib/utils'

import type { CreatorDestination } from './catalog'
import { CreatorToolArt, type CreatorToolArtKind } from './tool-art'
import { CreatorToolLink } from './tool-link'

type OrbProps = { fallback: ReactNode; size?: number }

function OrbFallback(props: OrbProps) {
  return props.fallback
}

const Orb = lazy<ComponentType<OrbProps>>(() =>
  import('@/components/elevenlabs/orb').then(
    (module) => ({ default: module.Orb }),
    () => ({ default: OrbFallback })
  )
)

const spectrumRows = 9
const spectrumCols = 26
// A mirrored voice spectrum: each column swells and settles in turn.
const spectrumFrames: Frame[] = Array.from({ length: 24 }, (_, frame) => {
  const phase = (frame / 24) * Math.PI * 2
  const middle = (spectrumRows - 1) / 2
  return Array.from({ length: spectrumRows }, (_, row) =>
    Array.from({ length: spectrumCols }, (_, col) => {
      const swell = Math.abs(Math.sin(col * 0.42 + phase))
      const envelope = 0.55 + 0.45 * Math.sin(col * 0.16 - phase)
      const reach = 0.6 + swell * envelope * middle
      const distance = Math.abs(row - middle)
      if (distance > reach) return 0
      return 1 - (distance / (middle + 1)) * 0.65
    })
  )
})

// The ElevenLabs UI Orb in its stock palette. Reduced motion keeps a flat disc
// instead of the shader.
export function CreatorOrb(props: { className?: string; size?: number }) {
  const reduceMotion = useReducedMotion()
  const fallback = (
    <span className='absolute inset-0 rounded-full bg-[#CADCFC]' />
  )

  return (
    <span
      aria-hidden='true'
      className={cn(
        'relative inline-block shrink-0 overflow-hidden rounded-full',
        props.className
      )}
    >
      {reduceMotion ? (
        fallback
      ) : (
        <Suspense fallback={fallback}>
          <Orb fallback={fallback} size={props.size} />
        </Suspense>
      )}
    </span>
  )
}

export function CreatorSpectrum(props: { className?: string }) {
  const reduceMotion = useReducedMotion()

  return (
    <Matrix
      aria-hidden='true'
      rows={spectrumRows}
      cols={spectrumCols}
      frames={spectrumFrames}
      fps={14}
      size={6}
      gap={3}
      autoplay={!reduceMotion}
      palette={{ on: 'currentColor', off: 'rgb(255 255 255 / 0.06)' }}
      className={props.className}
    />
  )
}

type CreatorToolProps = {
  destination: CreatorDestination
  className?: string
}

// An outlined icon square with its label underneath, as on the ElevenLabs home.
export function CreatorToolShortcut(props: CreatorToolProps) {
  const { t } = useTranslation()
  const Icon = props.destination.icon

  return (
    <CreatorToolLink
      destination={props.destination}
      className={cn(
        'focus-visible:outline-ring flex w-20 flex-col items-center gap-2 rounded-xl py-1 text-center outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-4',
        props.className
      )}
    >
      <span className='anx-icon-tile size-10 rounded-xl'>
        <Icon aria-hidden='true' className='size-[18px]' strokeWidth={1.75} />
      </span>
      <span className='text-foreground text-[13px] leading-tight font-medium text-balance'>
        {t(props.destination.title)}
      </span>
    </CreatorToolLink>
  )
}

// A soft grey tool card: artwork square on the start side, title and blurb.
export function CreatorToolCard(
  props: CreatorToolProps & { description: string; art?: CreatorToolArtKind }
) {
  const { t } = useTranslation()
  const id = useId()
  const Icon = props.destination.icon

  return (
    <CreatorToolLink
      destination={props.destination}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-description`}
      className={cn(
        'group bg-muted/70 hover:bg-muted focus-visible:outline-ring flex min-w-0 items-center gap-3 rounded-2xl p-1.5 pe-3 outline-none transition-colors focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-4',
        props.className
      )}
    >
      {props.art ? (
        <CreatorToolArt
          kind={props.art}
          className='aspect-square h-full max-h-28 shrink-0 rounded-xl transition-transform duration-200 group-hover:scale-[1.02]'
        />
      ) : (
        <span className='bg-background text-foreground grid aspect-square h-full max-h-28 shrink-0 place-items-center rounded-xl border shadow-xs transition-transform duration-200 group-hover:scale-[1.02]'>
          <Icon aria-hidden='true' className='size-7' strokeWidth={1.5} />
        </span>
      )}
      <span className='min-w-0 space-y-1'>
        <span id={`${id}-title`} className='block text-sm font-medium'>
          {t(props.destination.title)}
        </span>
        <span
          id={`${id}-description`}
          className='text-muted-foreground line-clamp-2 block text-xs leading-snug'
        >
          {props.description}
        </span>
      </span>
    </CreatorToolLink>
  )
}
