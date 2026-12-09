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
import { Plus, Trash2, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import type {
  MusicCompositionPlan,
  MusicCompositionSection,
} from '@/features/voice-tools/api'
import { cn } from '@/lib/utils'

import {
  MUSIC_SECTION_MAX_MS,
  MUSIC_SECTION_MIN_MS,
  formatMusicLength,
  sumPlanDurationMS,
} from '../constants'

function splitStyles(text: string): string[] {
  return text
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

interface CompositionPlanEditorProps {
  plan: MusicCompositionPlan
  workspace?: boolean
  disabled?: boolean
  respectSectionsDurations: boolean
  onRespectSectionsDurationsChange: (checked: boolean) => void
  onChange: (plan: MusicCompositionPlan) => void
  onClear: () => void
}

export function CompositionPlanEditor(props: CompositionPlanEditorProps) {
  const { t } = useTranslation()
  const sections: MusicCompositionSection[] = Array.isArray(props.plan.sections)
    ? props.plan.sections
    : []
  const totalMS = sumPlanDurationMS(props.plan)

  const updateSection = (
    index: number,
    patch: Partial<MusicCompositionSection>
  ) => {
    const next = sections.map((section, idx) =>
      idx === index ? { ...section, ...patch } : section
    )
    props.onChange({ ...props.plan, sections: next })
  }

  const addSection = () => {
    const next: MusicCompositionSection[] = [
      ...sections,
      {
        section_name: `Section ${sections.length + 1}`,
        positive_local_styles: [],
        negative_local_styles: [],
        duration_ms: 15000,
        lines: [],
      },
    ]
    props.onChange({ ...props.plan, sections: next })
  }

  const removeSection = (index: number) => {
    const next = sections.filter((_, idx) => idx !== index)
    props.onChange({ ...props.plan, sections: next })
  }

  return (
    <section
      aria-label={props.workspace ? t('Composition plan') : undefined}
      className={cn(
        'space-y-3',
        props.workspace
          ? 'w-full'
          : 'bg-background/80 mb-2 max-h-72 overflow-y-auto rounded-2xl border p-3'
      )}
    >
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <div className='flex items-center gap-2'>
          {props.workspace ? (
            <h2 className='text-sm font-semibold'>{t('Composition plan')}</h2>
          ) : (
            <span className='text-xs font-semibold'>
              {t('Composition plan')}
            </span>
          )}
          <span className='text-muted-foreground text-xs tabular-nums'>
            {sections.length} · {formatMusicLength(totalMS)}
          </span>
        </div>
        <div className='flex items-center gap-3'>
          <div className='flex items-center gap-1.5'>
            <label
              className='text-muted-foreground cursor-pointer text-xs select-none'
              htmlFor='music-studio-respect-durations'
            >
              {t('Strict section timing')}
            </label>
            <Switch
              checked={props.respectSectionsDurations}
              disabled={props.disabled}
              id='music-studio-respect-durations'
              onCheckedChange={(checked) =>
                props.onRespectSectionsDurationsChange(checked === true)
              }
            />
          </div>
          <Button
            aria-label={t('Clear plan')}
            disabled={props.disabled}
            onClick={props.onClear}
            size='icon-xs'
            type='button'
            variant='ghost'
          >
            <X className='size-3.5' aria-hidden='true' />
          </Button>
        </div>
      </div>

      <div className='grid grid-cols-1 gap-2 sm:grid-cols-2'>
        <label className='space-y-1'>
          <span className='text-muted-foreground text-xs'>
            {t('Global styles')}
          </span>
          <Input
            disabled={props.disabled}
            onChange={(event) =>
              props.onChange({
                ...props.plan,
                positive_global_styles: splitStyles(event.target.value),
              })
            }
            placeholder={t('e.g. warm lo-fi, acoustic piano, soft vinyl')}
            value={(props.plan.positive_global_styles ?? []).join(', ')}
          />
        </label>
        <label className='space-y-1'>
          <span className='text-muted-foreground text-xs'>
            {t('Avoid styles')}
          </span>
          <Input
            disabled={props.disabled}
            onChange={(event) =>
              props.onChange({
                ...props.plan,
                negative_global_styles: splitStyles(event.target.value),
              })
            }
            placeholder={t('e.g. harsh distortion, heavy metal')}
            value={(props.plan.negative_global_styles ?? []).join(', ')}
          />
        </label>
      </div>

      <div className='space-y-2'>
        {(() => {
          const seenNames = new Map<string, number>()
          return sections.map((section, index) => {
            const base = section.section_name || 'section'
            const occurrence = (seenNames.get(base) ?? 0) + 1
            seenNames.set(base, occurrence)
            const sectionKey = `${base}::${occurrence}`
            const seconds = Math.round((section.duration_ms || 0) / 1000)
            return (
              <div
                className={cn(
                  'space-y-2',
                  props.workspace
                    ? 'border-b py-2'
                    : 'bg-card/60 rounded-xl border p-2.5'
                )}
                key={sectionKey}
              >
                <div className='flex items-center gap-2'>
                  <Input
                    aria-label={t('Section name')}
                    className={cn(
                      'h-7 min-w-0 flex-1 font-medium',
                      props.workspace
                        ? 'border-transparent px-0 text-sm shadow-none focus-visible:border-input focus-visible:px-2'
                        : 'text-xs'
                    )}
                    disabled={props.disabled}
                    onChange={(event) =>
                      updateSection(index, { section_name: event.target.value })
                    }
                    value={section.section_name}
                  />
                  <div className='flex items-center gap-1'>
                    <Input
                      aria-label={t('Section duration (s)')}
                      className='h-7 w-18 text-right text-xs tabular-nums'
                      disabled={props.disabled}
                      max={MUSIC_SECTION_MAX_MS / 1000}
                      min={MUSIC_SECTION_MIN_MS / 1000}
                      onChange={(event) => {
                        const nextSec = Number(event.target.value)
                        if (!Number.isFinite(nextSec)) return
                        updateSection(index, {
                          duration_ms: Math.round(nextSec * 1000),
                        })
                      }}
                      type='number'
                      value={seconds}
                    />
                    <span className='text-muted-foreground text-xs'>s</span>
                  </div>
                  <Button
                    aria-label={t('Remove section')}
                    disabled={props.disabled || sections.length <= 1}
                    onClick={() => removeSection(index)}
                    size='icon-xs'
                    type='button'
                    variant='ghost'
                  >
                    <Trash2 className='size-3.5' aria-hidden='true' />
                  </Button>
                </div>
                <Textarea
                  aria-label={t('Lyrics or section cues')}
                  className={cn(
                    'min-h-14 resize-none',
                    props.workspace
                      ? 'border-transparent px-0 text-sm shadow-none focus-visible:border-input focus-visible:px-2'
                      : 'text-xs'
                  )}
                  disabled={props.disabled}
                  onChange={(event) => {
                    const lines = event.target.value
                      .split('\n')
                      .map((line) => line.trim())
                      .filter(Boolean)
                    updateSection(index, { lines })
                  }}
                  placeholder={t(
                    'Lyrics (one line per row, leave empty for instrumental)'
                  )}
                  rows={2}
                  value={(section.lines ?? []).join('\n')}
                />
              </div>
            )
          })
        })()}
      </div>

      <Button
        disabled={props.disabled}
        onClick={addSection}
        size='xs'
        type='button'
        variant='outline'
      >
        <Plus className='size-3.5' aria-hidden='true' />
        {t('Add section')}
      </Button>
    </section>
  )
}
