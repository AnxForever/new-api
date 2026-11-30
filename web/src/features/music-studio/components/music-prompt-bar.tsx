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
  ArrowUp,
  AudioLines,
  Clock4,
  Loader2,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import {
  createMusicPlan,
  type MusicCompositionPlan,
} from '@/features/voice-tools/api'
import { formatBillingCurrencyFromUSD } from '@/lib/currency'
import { getServerErrorMessage } from '@/lib/server-error-message'
import { cn } from '@/lib/utils'

import {
  MUSIC_LENGTH_OPTIONS_MS,
  MUSIC_MODEL_OPTIONS,
  MUSIC_OUTPUT_FORMAT_OPTIONS,
  MUSIC_PROMPT_LIMIT_RUNES,
  MUSIC_SECTION_MAX_MS,
  MUSIC_SECTION_MIN_MS,
  MUSIC_TOTAL_MAX_MS,
  formatMusicLength,
  sumPlanDurationMS,
} from '../constants'
import type { MusicPromptInput } from '../types'
import { CompositionPlanEditor } from './composition-plan-editor'

interface MusicPromptBarProps {
  busy: boolean
  pricePerSecond: number | null
  draft?: MusicPromptInput | null
  draftVersion?: number
  onSubmit: (input: MusicPromptInput) => void
}

const PILL_CLASS =
  'flex h-9 items-center gap-1.5 rounded-full border bg-background px-3 text-sm'

export function MusicPromptBar(props: MusicPromptBarProps) {
  const { t } = useTranslation()
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const [prompt, setPrompt] = useState('')
  const [lengthMS, setLengthMS] = useState<number>(30000)
  const [modelID, setModelID] = useState<string>('music_v2_5')
  const [instrumental, setInstrumental] = useState(false)
  const [outputFormat, setOutputFormat] = useState<string>('mp3_44100_128')
  const [seedText, setSeedText] = useState('')
  const [storeForInpainting, setStoreForInpainting] = useState(false)
  const [signWithC2PA, setSignWithC2PA] = useState(false)
  const [respectSectionsDurations, setRespectSectionsDurations] = useState(true)
  const [plan, setPlan] = useState<MusicCompositionPlan | null>(null)
  const [planning, setPlanning] = useState(false)

  const grow = (element: HTMLTextAreaElement) => {
    element.style.height = 'auto'
    element.style.height = `${element.scrollHeight}px`
  }

  useEffect(() => {
    if (!props.draft) return
    setPrompt(props.draft.prompt)
    setLengthMS(props.draft.lengthMS)
    setModelID(props.draft.modelID)
    setInstrumental(props.draft.instrumental)
    setOutputFormat(props.draft.outputFormat || 'mp3_44100_128')
    setSeedText(props.draft.seed != null ? String(props.draft.seed) : '')
    setStoreForInpainting(props.draft.storeForInpainting === true)
    setSignWithC2PA(props.draft.signWithC2PA === true)
    setRespectSectionsDurations(props.draft.respectSectionsDurations !== false)
    setPlan(props.draft.compositionPlan ?? null)
    const element = textareaRef.current
    if (element) {
      // Wait for React to commit the new value before measuring scrollHeight.
      requestAnimationFrame(() => {
        grow(element)
        element.focus()
      })
    }
  }, [props.draft, props.draftVersion])

  const effectiveLengthMS = plan ? sumPlanDurationMS(plan) : lengthMS
  const runeCount = [...prompt.trim()].length
  const estimate =
    props.pricePerSecond != null && effectiveLengthMS > 0
      ? props.pricePerSecond * (effectiveLengthMS / 1000)
      : null

  const parseSeed = (): number | undefined | 'invalid' => {
    const trimmed = seedText.trim()
    if (!trimmed) return undefined
    const parsed = Number(trimmed)
    if (!Number.isInteger(parsed) || parsed < 0) return 'invalid'
    return parsed
  }

  const handleGeneratePlan = async () => {
    const trimmed = prompt.trim()
    if (!trimmed || props.busy || planning) return
    if (runeCount > MUSIC_PROMPT_LIMIT_RUNES) {
      toast.error(t('The music description cannot exceed 2000 characters'))
      return
    }
    setPlanning(true)
    try {
      const generated = await createMusicPlan({
        prompt: trimmed,
        music_length_ms: lengthMS,
        model_id: modelID,
        source_composition_plan: plan ?? undefined,
      })
      setPlan(generated)
      toast.success(t('Composition plan ready'))
    } catch (error) {
      toast.error(getServerErrorMessage(error, t('Failed to generate plan')))
    } finally {
      setPlanning(false)
    }
  }

  const submit = () => {
    if (props.busy || planning) return
    const seed = parseSeed()
    if (seed === 'invalid') {
      toast.error(t('Seed must be a non-negative integer'))
      return
    }
    if (plan) {
      const sections = Array.isArray(plan.sections) ? plan.sections : []
      const chunks = Array.isArray(plan.chunks) ? plan.chunks : []
      const entries = [...sections, ...chunks]
      if (entries.length === 0) {
        toast.error(t('Add at least one section to the composition plan'))
        return
      }
      let total = 0
      for (const entry of entries) {
        const dur = Number(entry.duration_ms)
        if (
          !Number.isInteger(dur) ||
          dur < MUSIC_SECTION_MIN_MS ||
          dur > MUSIC_SECTION_MAX_MS
        ) {
          toast.error(
            t('Each section duration must be between 3 and 120 seconds')
          )
          return
        }
        total += dur
      }
      if (total > MUSIC_TOTAL_MAX_MS) {
        toast.error(t('Total plan duration cannot exceed 10 minutes'))
        return
      }
      const label =
        prompt.trim() ||
        (plan.positive_global_styles ?? []).join(', ') ||
        t('Composition plan')
      props.onSubmit({
        prompt: label,
        lengthMS: total,
        modelID,
        instrumental: false,
        outputFormat,
        seed,
        storeForInpainting: storeForInpainting || undefined,
        signWithC2PA: signWithC2PA || undefined,
        respectSectionsDurations,
        compositionPlan: plan,
      })
      return
    }

    const trimmed = prompt.trim()
    if (!trimmed) return
    if (runeCount > MUSIC_PROMPT_LIMIT_RUNES) {
      toast.error(t('The music description cannot exceed 2000 characters'))
      return
    }
    props.onSubmit({
      prompt: trimmed,
      lengthMS,
      modelID,
      instrumental,
      outputFormat,
      seed,
      storeForInpainting: storeForInpainting || undefined,
      signWithC2PA: signWithC2PA || undefined,
    })
    setPrompt('')
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto'
    }
  }

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault()
      submit()
    }
  }

  const hasAdvanced =
    outputFormat !== 'mp3_44100_128' ||
    seedText.trim() !== '' ||
    storeForInpainting ||
    signWithC2PA
  const canSubmit = Boolean(plan || prompt.trim()) && !props.busy && !planning

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      {plan ? (
        <CompositionPlanEditor
          disabled={props.busy || planning}
          onChange={setPlan}
          onClear={() => setPlan(null)}
          onRespectSectionsDurationsChange={setRespectSectionsDurations}
          plan={plan}
          respectSectionsDurations={respectSectionsDurations}
        />
      ) : null}
      <div className='berry-panel border-border/80 bg-card/85 focus-within:border-primary/60 focus-within:ring-ring/25 rounded-3xl border p-2.5 shadow-sm backdrop-blur transition-[border-color,box-shadow] focus-within:ring-3'>
        <Textarea
          ref={textareaRef}
          value={prompt}
          disabled={props.busy || planning}
          placeholder={
            plan
              ? t('Describe how to refine the plan, or generate from the plan above...')
              : t('Describe the music you want to create...')
          }
          rows={1}
          className='max-h-40 min-h-12 resize-none overflow-y-auto border-0 bg-transparent px-3 pt-2.5 text-sm shadow-none focus-visible:ring-0'
          onChange={(event) => {
            setPrompt(event.target.value)
            grow(event.target)
          }}
          onKeyDown={handleKeyDown}
        />
        <div className='mt-1.5 flex flex-wrap items-center justify-between gap-2 px-1'>
          <div className='flex flex-wrap items-center gap-1.5'>
            {!plan ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      className={cn(PILL_CLASS, 'px-3')}
                      size='sm'
                      type='button'
                      variant='outline'
                    />
                  }
                >
                  <Clock4 className='size-4 text-muted-foreground' />
                  {formatMusicLength(lengthMS)}
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>{t('Duration')}</DropdownMenuLabel>
                    <DropdownMenuSeparator />
                    <DropdownMenuRadioGroup
                      value={String(lengthMS)}
                      onValueChange={(value) => setLengthMS(Number(value))}
                    >
                      {MUSIC_LENGTH_OPTIONS_MS.map((ms) => (
                        <DropdownMenuRadioItem key={ms} value={String(ms)}>
                          {formatMusicLength(ms)}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    className={cn(PILL_CLASS, 'px-3')}
                    size='sm'
                    type='button'
                    variant='outline'
                  />
                }
              >
                <AudioLines className='size-4 text-muted-foreground' />
                {MUSIC_MODEL_OPTIONS.find((m) => m.id === modelID)?.label}
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuGroup>
                  <DropdownMenuLabel>{t('Model')}</DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  <DropdownMenuRadioGroup
                    value={modelID}
                    onValueChange={setModelID}
                  >
                    {MUSIC_MODEL_OPTIONS.map((model) => (
                      <DropdownMenuRadioItem key={model.id} value={model.id}>
                        {model.label}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            {!plan ? (
              <div className={PILL_CLASS}>
                <label
                  className='cursor-pointer select-none'
                  htmlFor='music-studio-instrumental'
                >
                  {t('Instrumental')}
                </label>
                <Switch
                  checked={instrumental}
                  id='music-studio-instrumental'
                  onCheckedChange={(checked) => setInstrumental(checked === true)}
                />
              </div>
            ) : null}
            <Button
              className={cn(PILL_CLASS, 'px-3')}
              disabled={!prompt.trim() || props.busy || planning}
              onClick={() => void handleGeneratePlan()}
              size='sm'
              type='button'
              variant='outline'
            >
              {planning ? (
                <Loader2 className='size-4 animate-spin' aria-hidden='true' />
              ) : (
                <Sparkles className='text-muted-foreground size-4' aria-hidden='true' />
              )}
              {plan ? t('Refine plan') : t('Plan')}
            </Button>
            <Popover>
              <PopoverTrigger
                render={
                  <Button
                    aria-label={t('Advanced options')}
                    className={cn(
                      PILL_CLASS,
                      'px-3',
                      hasAdvanced && 'border-primary/50 text-primary'
                    )}
                    size='sm'
                    type='button'
                    variant='outline'
                  />
                }
              >
                <SlidersHorizontal className='size-4' aria-hidden='true' />
              </PopoverTrigger>
              <PopoverContent align='start' className='w-72 space-y-3 p-3' side='top'>
                <div className='space-y-1.5'>
                  <span className='text-xs font-medium'>{t('Output format')}</span>
                  <div className='grid grid-cols-2 gap-1.5'>
                    {MUSIC_OUTPUT_FORMAT_OPTIONS.map((option) => (
                      <Button
                        key={option.id}
                        onClick={() => setOutputFormat(option.id)}
                        size='xs'
                        type='button'
                        variant={
                          outputFormat === option.id ? 'default' : 'outline'
                        }
                      >
                        {option.label}
                      </Button>
                    ))}
                  </div>
                </div>
                <label className='block space-y-1'>
                  <span className='text-xs font-medium'>{t('Seed')}</span>
                  <Input
                    inputMode='numeric'
                    onChange={(event) => setSeedText(event.target.value)}
                    placeholder={t('Optional integer')}
                    value={seedText}
                  />
                </label>
                <div className='flex items-center justify-between gap-2'>
                  <label
                    className='cursor-pointer select-none text-xs font-medium'
                    htmlFor='music-studio-inpainting'
                  >
                    {t('Store for inpainting')}
                  </label>
                  <Switch
                    checked={storeForInpainting}
                    id='music-studio-inpainting'
                    onCheckedChange={(checked) =>
                      setStoreForInpainting(checked === true)
                    }
                  />
                </div>
                <div className='flex items-center justify-between gap-2'>
                  <label
                    className='cursor-pointer select-none text-xs font-medium'
                    htmlFor='music-studio-c2pa'
                  >
                    {t('Sign with C2PA')}
                  </label>
                  <Switch
                    checked={signWithC2PA}
                    id='music-studio-c2pa'
                    onCheckedChange={(checked) =>
                      setSignWithC2PA(checked === true)
                    }
                  />
                </div>
              </PopoverContent>
            </Popover>
          </div>
          <div className='flex items-center gap-2 pr-1'>
            {estimate != null ? (
              <span className='text-muted-foreground text-xs tabular-nums'>
                {t('Estimate')} ≈{' '}
                {formatBillingCurrencyFromUSD(estimate)}
              </span>
            ) : null}
            {runeCount > MUSIC_PROMPT_LIMIT_RUNES - 200 ? (
              <span
                className={cn(
                  'text-xs tabular-nums',
                  runeCount > MUSIC_PROMPT_LIMIT_RUNES
                    ? 'text-destructive'
                    : 'text-muted-foreground'
                )}
              >
                {runeCount}/{MUSIC_PROMPT_LIMIT_RUNES}
              </span>
            ) : null}
            <Button
              aria-label={t('Generate music')}
              className='size-9 rounded-full'
              disabled={!canSubmit}
              size='icon'
              type='submit'
            >
              {props.busy ? (
                <Loader2 className='size-4 animate-spin' />
              ) : (
                <ArrowUp className='size-4' />
              )}
            </Button>
          </div>
        </div>
      </div>
    </form>
  )
}
