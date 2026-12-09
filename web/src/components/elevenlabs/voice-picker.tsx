/*!
 * Adapted from ElevenLabs UI at 1909af6b522dc97f2ec8f49230be2e9a1a7f6e7e.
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

'use client'

import { ChevronsUpDown, Mic } from 'lucide-react'
import {
  lazy,
  Suspense,
  useId,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { useMediaQuery } from '@/hooks/use-media-query'
import { cn } from '@/lib/utils'

function OrbFallback({ fallback }: { fallback: ReactNode }) {
  return fallback
}

const PickerOrb = lazy<ComponentType<{ fallback: ReactNode }>>(() =>
  import('./orb').then(
    ({ Orb }) => ({ default: Orb }),
    () => ({ default: OrbFallback })
  )
)

export interface VoicePickerGroup {
  label: string
  items: {
    value: string
    label: string
    keywords?: string[]
    disabled?: boolean
  }[]
}

interface VoicePickerProps {
  groups: VoicePickerGroup[]
  value: string
  selectedLabel?: string
  disabled?: boolean
  className?: string
  onValueChange: (value: string) => void
}

export function VoicePicker({
  groups,
  value,
  selectedLabel,
  disabled,
  className,
  onValueChange,
}: VoicePickerProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const searchInput = useRef<HTMLInputElement>(null)
  const reduceMotion = useMediaQuery('(prefers-reduced-motion: reduce)')
  const canAnimateOrb =
    !disabled && !reduceMotion && typeof WebGL2RenderingContext !== 'undefined'
  const voiceIcon = (
    <Mic className='text-muted-foreground size-4' aria-hidden='true' />
  )
  const selectionId = useId()
  const voiceLabel = t('Voice')
  const searchLabel = t('Search voices...')
  let selection = selectedLabel
  for (const { items } of groups) {
    if (selection) break
    selection = items.find((item) => item.value === value)?.label
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<Button variant='outline' size='sm' />}
        role='combobox'
        aria-label={voiceLabel}
        aria-describedby={selection ? selectionId : undefined}
        disabled={disabled}
        className={cn('w-full min-w-0 justify-between', className)}
      >
        {selection ? (
          <span className='flex min-w-0 items-center gap-2'>
            <span
              className='relative grid size-5 shrink-0 place-items-center'
              aria-hidden='true'
            >
              {canAnimateOrb ? (
                <Suspense fallback={voiceIcon}>
                  <PickerOrb fallback={voiceIcon} />
                </Suspense>
              ) : (
                voiceIcon
              )}
            </span>
            <span id={selectionId} className='truncate'>
              {selection}
            </span>
          </span>
        ) : (
          voiceLabel
        )}
        <ChevronsUpDown className='ms-2 size-4 opacity-50' aria-hidden='true' />
      </PopoverTrigger>
      <PopoverContent
        align='start'
        aria-label={voiceLabel}
        className='max-h-(--available-height) w-(--anchor-width) max-w-(--available-width) gap-0 p-0'
        initialFocus={searchInput}
      >
        <Command label={searchLabel}>
          <CommandInput ref={searchInput} placeholder={searchLabel} />
          <CommandList>
            <CommandEmpty>{t('No results found.')}</CommandEmpty>
            {groups.map((group) => (
              <CommandGroup key={group.label} heading={group.label}>
                {group.items.map((item) => (
                  <CommandItem
                    key={item.value}
                    value={item.value}
                    keywords={[item.label, ...(item.keywords ?? [])]}
                    disabled={item.disabled}
                    data-checked={value === item.value}
                    onSelect={() => {
                      onValueChange(item.value)
                      setOpen(false)
                    }}
                    className='gap-3'
                  >
                    <span
                      className='bg-muted text-muted-foreground grid size-7 shrink-0 place-items-center rounded-full'
                      aria-hidden='true'
                    >
                      <Mic className='size-3.5' />
                    </span>
                    <span className='min-w-0 flex-1 font-medium wrap-break-word'>
                      {item.label}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
