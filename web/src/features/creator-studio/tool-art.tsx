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
import { cn } from '@/lib/utils'

export type CreatorToolArtKind =
  | 'stt'
  | 'dubbing'
  | 'music'
  | 'longform'
  | 'dialogue'
  | 'sfx'

// Deterministic bar heights (in %) so every render draws the same waveform.
function bars(count: number, seed: number) {
  return Array.from({ length: count }, (_, index) => {
    const wave = Math.abs(Math.sin(index * 0.9 + seed) * Math.cos(index * 0.37))
    return { id: `bar-${seed}-${index}`, height: Math.round(22 + wave * 78) }
  })
}

const PIANO_KEYS = ['c', 'd', 'e', 'f', 'g', 'a', 'b'] as const

function Bars(props: { count: number; seed: number; className?: string }) {
  return (
    <span className={cn('flex h-full items-center gap-[2px]', props.className)}>
      {bars(props.count, props.seed).map((bar) => (
        <span
          key={bar.id}
          className='w-[2px] rounded-full bg-current'
          style={{ height: `${bar.height}%` }}
        />
      ))}
    </span>
  )
}

function Line(props: { className?: string }) {
  return (
    <span
      className={cn(
        'block h-1 rounded-full bg-current opacity-25',
        props.className
      )}
    />
  )
}

const TINT: Record<CreatorToolArtKind, string> = {
  stt: 'bg-sky-50 dark:bg-sky-400/10',
  dubbing: 'bg-amber-50 dark:bg-amber-400/10',
  music: 'bg-violet-50 dark:bg-violet-400/10',
  longform: 'bg-stone-100 dark:bg-stone-400/10',
  dialogue: 'bg-rose-50 dark:bg-rose-400/10',
  sfx: 'bg-emerald-50 dark:bg-emerald-400/10',
}

const PAPER =
  'bg-background text-foreground rounded-md shadow-[0_1px_2px_rgb(0_0_0/0.08)] ring-1 ring-black/5 dark:ring-white/10'

// A small monochrome scene for each studio tool, drawn in place of a bare icon
// so the tool cards read at a glance. Purely decorative.
export function CreatorToolArt(props: {
  kind: CreatorToolArtKind
  className?: string
}) {
  let scene = null
  if (props.kind === 'stt') {
    scene = (
      <span className='flex w-[72%] flex-col gap-1.5'>
        <span className={cn(PAPER, 'flex h-5 items-center px-1.5')}>
          <Bars count={18} seed={1} className='h-3' />
        </span>
        <span className={cn(PAPER, 'flex flex-col gap-1 p-1.5')}>
          <Line className='w-full' />
          <Line className='w-4/5' />
          <Line className='w-3/5' />
        </span>
      </span>
    )
  } else if (props.kind === 'dubbing') {
    scene = (
      <span className='relative h-[64%] w-[76%]'>
        <span
          className={cn(
            PAPER,
            'absolute start-0 top-0 flex h-6 w-[70%] items-center px-1.5'
          )}
        >
          <Bars count={12} seed={2} className='h-3' />
        </span>
        <span className='bg-foreground text-background absolute end-0 bottom-0 flex h-6 w-[70%] items-center justify-end rounded-md px-1.5'>
          <Bars count={12} seed={5} className='h-3' />
        </span>
      </span>
    )
  } else if (props.kind === 'music') {
    scene = (
      <span className={cn(PAPER, 'flex h-[62%] w-[74%] flex-col gap-1 p-1.5')}>
        <Bars count={14} seed={3} className='h-1/2 items-end' />
        <span className='flex flex-1 gap-[2px]'>
          {PIANO_KEYS.map((key, index) => (
            <span
              key={key}
              className={cn(
                'flex-1 rounded-[2px]',
                index % 3 === 1 ? 'bg-foreground' : 'bg-foreground/10'
              )}
            />
          ))}
        </span>
      </span>
    )
  } else if (props.kind === 'longform') {
    scene = (
      <span
        className={cn(
          PAPER,
          'relative flex h-[72%] w-[58%] flex-col gap-1 p-1.5 pt-2'
        )}
      >
        <Line className='w-3/5 opacity-60' />
        <Line className='w-full' />
        <Line className='w-full' />
        <Line className='w-4/5' />
        <Line className='w-full' />
        <span className='bg-foreground text-background absolute -end-2 -bottom-2 grid size-5 place-items-center rounded-full'>
          <span className='ms-[1px] size-0 border-y-[3px] border-s-[5px] border-y-transparent border-s-current' />
        </span>
      </span>
    )
  } else if (props.kind === 'dialogue') {
    scene = (
      <span className='flex w-[76%] flex-col gap-1.5'>
        <span className='flex items-center gap-1'>
          <span className='bg-foreground size-3 shrink-0 rounded-full' />
          <span className={cn(PAPER, 'flex h-4 w-3/4 items-center px-1')}>
            <Line className='w-full' />
          </span>
        </span>
        <span className='flex flex-row-reverse items-center gap-1'>
          <span className='bg-muted-foreground/60 size-3 shrink-0 rounded-full' />
          <span className={cn(PAPER, 'flex h-4 w-3/5 items-center px-1')}>
            <Line className='w-full' />
          </span>
        </span>
        <span className='flex items-center gap-1'>
          <span className='bg-foreground size-3 shrink-0 rounded-full' />
          <span className={cn(PAPER, 'flex h-4 w-1/2 items-center px-1')}>
            <Line className='w-full' />
          </span>
        </span>
      </span>
    )
  } else {
    scene = (
      <span className='relative grid size-[70%] place-items-center'>
        <span className='absolute inset-0 rounded-full border border-current opacity-15' />
        <span className='absolute inset-[18%] rounded-full border border-current opacity-30' />
        <span
          className={cn(
            PAPER,
            'relative flex h-6 w-[78%] items-center justify-center rounded-full px-1.5'
          )}
        >
          <Bars count={11} seed={7} className='h-4' />
        </span>
      </span>
    )
  }

  return (
    <span
      aria-hidden='true'
      className={cn(
        'text-foreground grid place-items-center overflow-hidden',
        TINT[props.kind],
        props.className
      )}
    >
      {scene}
    </span>
  )
}
