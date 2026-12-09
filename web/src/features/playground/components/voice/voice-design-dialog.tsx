/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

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
  BookOpen,
  ChevronDown,
  Coffee,
  Loader2,
  Moon,
  Radio,
  RefreshCw,
  SlidersHorizontal,
  Snowflake,
  Sparkles,
  Sun,
  Upload,
} from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Dialog } from '@/components/dialog'
import { CreatorAudioPlayer } from '@/components/elevenlabs/creator-audio-player'
import { Matrix } from '@/components/elevenlabs/matrix'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { toastSpeechError } from '@/features/playground/lib/speech-error-toast'
import { cn } from '@/lib/utils'

import {
  createDesignVoice,
  previewDesignVoice,
  previewRemixVoice,
  type DesignVoiceOptions,
} from '../../api'
import { OFFICIAL_VOICE_GROUP } from '../../lib/voice/voice-model-options'
import type { DesignVoicePreview } from '../../types'

interface VoiceDesignDialogProps {
  open: boolean
  presentation?: 'dialog' | 'workspace'
  initialMode?: DesignMode
  model: string
  group: string
  /** Upstream provider from the official catalog; Fish uses a different design API. */
  provider?: string
  /** The caller's own usable official voices, eligible for remixing. */
  voices: Array<{ voice_id: string; name: string }>
  remixAvailable?: boolean
  /** When set, open straight into remix mode with this voice selected. */
  remixVoiceId?: string
  /** Artwork shown above the workspace heading before any take exists. */
  hero?: ReactNode
  onSwitchGroup?: (group: string) => void
  onOpenChange?: (open: boolean) => void
  /** Reload the catalog and select the new voice. */
  onSaved: (voiceId: string) => Promise<void> | void
}

type DesignMode = 'design' | 'remix'

// The two generation models are not interchangeable: v3 is the current one and
// the only one that accepts a reference recording, v2 is the only one with the
// "quality" knob (and is what the provider used before v3 existed).
const DESIGN_MODELS = [
  { value: 'eleven_ttv_v3', label: 'Standard (recommended)' },
  {
    value: 'eleven_multilingual_ttv_v2',
    label: 'Classic v2 (has a quality knob)',
  },
]

// Reference recordings are sent inline as base64; anything past ~8 MB of input
// audio would be rejected by the server anyway.
const REFERENCE_MAX_BYTES = 8 << 20
const MIN_DESCRIPTION_LENGTH = 8

// Each chip is a phrase the caller would otherwise have to think up: tapping
// one appends it to the description, tapping again removes it.
const DESIGN_CHIPS = [
  '低沉磁性',
  '清亮',
  '温柔',
  '沙哑',
  '少年感',
  '知性女声',
  '深夜电台',
  '有声书',
  '懒洋洋',
  '元气',
]

// Starting points in the spirit of the ElevenLabs voice design gallery: each
// fills the prompt with a full description the caller can then edit.
// Most people here are looking for a companion's voice, so the starters are
// the voices they ask for most: a gentle boyfriend first, then the classic
// types, all written the way the design model reads best.
const DESIGN_EXAMPLES = [
  {
    icon: Moon,
    title: 'Late-night boyfriend',
    prompt:
      'A gentle young man speaking softly late at night, low and close, warm and patient, with a hint of teasing in his voice.',
  },
  {
    icon: Sun,
    title: 'Sunny boyfriend',
    prompt:
      'A bright, clear young male voice, sunny and playful, laughing easily and full of warmth.',
  },
  {
    icon: Snowflake,
    title: 'Cool and reserved',
    prompt:
      'A cool, restrained adult male voice, calm and a little distant, yet every word sounds careful and tender.',
  },
  {
    icon: Coffee,
    title: 'Mature and steady',
    prompt:
      'A deep, mature man in his thirties, steady and reassuring, speaking slowly with a slightly husky warmth.',
  },
  {
    icon: Radio,
    title: 'Late-night radio host',
    prompt:
      'A low, warm adult male voice, like a late-night radio host speaking slowly and close to the microphone.',
  },
  {
    icon: BookOpen,
    title: 'Bedtime storyteller',
    prompt:
      'A soft, gentle young woman telling a bedtime story, calm and unhurried, with a smile in her voice.',
  },
] as const

const REMIX_CHIPS = [
  '更年轻',
  '更成熟',
  '更温柔',
  '更沙哑',
  '语速更慢',
  '语速更快',
]

function splitDescription(text: string): string[] {
  return text
    .split(/[，,]/)
    .map((part) => part.trim())
    .filter(Boolean)
}

function togglePhrase(text: string, phrase: string): string {
  const parts = splitDescription(text)
  if (parts.includes(phrase)) {
    return parts.filter((part) => part !== phrase).join('，')
  }
  return [...parts, phrase].join('，')
}

function suggestName(description: string, fallback: string): string {
  const text = description.replaceAll(/[，。,.、；;：:\s]+/g, ' ').trim()
  const name = [...text].slice(0, 12).join('').trim()
  return name || fallback
}

function previewSource(preview: DesignVoicePreview): string {
  return `data:${preview.media_type || 'audio/mpeg'};base64,${preview.audio_base_64}`
}

/**
 * One-sentence voice design: describe the voice, listen to three takes, save
 * the one you like. The saved voice is a normal official voice the caller
 * owns; it uses one official slot and is never put away automatically because
 * there is no recording to rebuild it from.
 */
export function VoiceDesignDialog({
  open,
  presentation = 'dialog',
  initialMode = 'design',
  model,
  group,
  provider,
  voices,
  remixAvailable = true,
  remixVoiceId,
  hero,
  onSwitchGroup,
  onOpenChange,
  onSaved,
}: VoiceDesignDialogProps) {
  const { t } = useTranslation()
  const reduceMotion = useReducedMotion()
  const [mode, setMode] = useState<DesignMode>(initialMode)
  const [sourceId, setSourceId] = useState('')
  const [description, setDescription] = useState('')
  const [previews, setPreviews] = useState<DesignVoicePreview[]>([])
  const [effectiveDescription, setEffectiveDescription] = useState('')
  const [previewsLeft, setPreviewsLeft] = useState<number | null>(null)
  const [selectedId, setSelectedId] = useState('')
  const [auditionId, setAuditionId] = useState('')
  const [name, setName] = useState('')
  const [generating, setGenerating] = useState(false)
  const [saving, setSaving] = useState(false)

  // Advanced knobs. `null` means "not touched": nothing is sent, so the
  // provider keeps its own default instead of ours becoming the new default.
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [designModelId, setDesignModelId] = useState(DESIGN_MODELS[0].value)
  const [guidance, setGuidance] = useState<number | null>(null)
  const [loudness, setLoudness] = useState<number | null>(null)
  const [seed, setSeed] = useState('')
  const [quality, setQuality] = useState<number | null>(null)
  const [enhance, setEnhance] = useState(false)
  const [referenceName, setReferenceName] = useState('')
  const [referenceAudio, setReferenceAudio] = useState('')
  const [promptStrength, setPromptStrength] = useState(0.5)
  const [previewText, setPreviewText] = useState('你好，这是我的新音色。')
  const [language, setLanguage] = useState('zh')
  const [speed, setSpeed] = useState<number | null>(null)
  const [numStep, setNumStep] = useState<number | null>(null)
  const [instructGuidance, setInstructGuidance] = useState<number | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null)
  const previewHeadingRef = useRef<HTMLHeadingElement | null>(null)
  const promptRef = useRef<HTMLTextAreaElement | null>(null)

  const inOfficialGroup = group === OFFICIAL_VOICE_GROUP
  const isFish = provider === 'fish'
  const workspace = presentation === 'workspace'
  const busy = generating || saving
  const descriptionLength = [...description.trim()].length
  const tooShort = descriptionLength < MIN_DESCRIPTION_LENGTH
  const showPromptHint = descriptionLength > 0 && tooShort
  const remix = mode === 'remix'
  const missingSource = remix && !sourceId
  // Remix always runs on the account's own model, and `quality` only exists on
  // v2; both checks mirror what the server enforces.
  const qualityAllowed =
    !remix && designModelId === 'eleven_multilingual_ttv_v2'
  const previewLimitReached =
    (workspace || previews.length > 0) &&
    previewsLeft !== null &&
    previewsLeft <= 0
  const canGenerate =
    inOfficialGroup &&
    Boolean(model) &&
    !tooShort &&
    (!isFish || Boolean(previewText.trim())) &&
    !missingSource &&
    !busy &&
    !previewLimitReached

  let previewHint = t('One sentence is enough — no recording needed.')
  if (previewsLeft !== null) {
    previewHint = t('Previews left today: {{n}}', { n: previewsLeft })
  } else if (remix) {
    previewHint = t(
      'The original voice is not changed; saving creates a new one.'
    )
  }

  const reset = useCallback(() => {
    setSourceId('')
    setDescription('')
    setPreviews([])
    setEffectiveDescription('')
    setPreviewsLeft(null)
    setSelectedId('')
    setAuditionId('')
    setName('')
    setGenerating(false)
    setSaving(false)
    setAdvancedOpen(false)
    setDesignModelId(isFish ? 'voice-design-1' : DESIGN_MODELS[0].value)
    setGuidance(null)
    setLoudness(null)
    setSeed('')
    setQuality(null)
    setEnhance(false)
    setReferenceName('')
    setReferenceAudio('')
    setPromptStrength(0.5)
    setPreviewText('你好，这是我的新音色。')
    setLanguage('zh')
    setSpeed(null)
    setNumStep(null)
    setInstructGuidance(null)
    if (fileRef.current) fileRef.current.value = ''
  }, [isFish])

  const changeMode = (next: DesignMode) => {
    if (next === mode) return
    setMode(next)
    // Previews belong to what produced them (a description or a source voice).
    setPreviews([])
    setEffectiveDescription('')
    setSelectedId('')
    setAuditionId('')
    setPreviewsLeft(null)
  }

  useEffect(() => {
    if (!open) reset()
  }, [open, reset])

  // Opening from a voice card goes straight to remixing that voice; opening
  // from the section button starts a fresh description.
  useEffect(() => {
    if (!open) return
    let nextMode = initialMode
    if (isFish) nextMode = 'design'
    else if (remixVoiceId) nextMode = 'remix'
    setMode(nextMode)
    setSourceId(isFish ? '' : (remixVoiceId ?? ''))
    setDesignModelId(isFish ? 'voice-design-1' : DESIGN_MODELS[0].value)
    setDescription('')
    setPreviews([])
    setEffectiveDescription('')
    setSelectedId('')
    setAuditionId('')
    setPreviewsLeft(null)
  }, [open, initialMode, remixVoiceId, isFish])

  // Reading the clip here keeps the key and the audio on this side of the
  // wire: the recording is sent inline with the preview request and never
  // stored anywhere.
  const pickReference = async (file: File | null) => {
    if (!file) return
    if (file.size > REFERENCE_MAX_BYTES) {
      toast.error(t('The recording must be under 8 MB.'))
      return
    }
    if (!file.type.startsWith('audio/')) {
      toast.error(t('Please choose an audio file (MP3, WAV or M4A).'))
      return
    }
    let result = ''
    try {
      const buffer = await file.arrayBuffer()
      // A plain base64 body is all the server wants; the leading data: URL is
      // stripped so the payload is the smallest it can be.
      let binary = ''
      const bytes = new Uint8Array(buffer)
      const chunk = 0x8000
      for (let offset = 0; offset < bytes.length; offset += chunk) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
      }
      result = btoa(binary)
    } catch {
      toast.error(t('Could not read the recording. Please try another file.'))
      return
    }
    setReferenceAudio(result)
    setReferenceName(file.name)
    // A reference clip only works on v3, so choosing one switches the model
    // rather than letting the server refuse the request.
    setDesignModelId('eleven_ttv_v3')
  }

  const clearReference = () => {
    setReferenceAudio('')
    setReferenceName('')
    if (fileRef.current) fileRef.current.value = ''
  }

  const generate = async () => {
    if (!canGenerate) return
    const seedValue = seed.trim() === '' ? undefined : Number(seed)
    if (seedValue !== undefined && !Number.isInteger(seedValue)) {
      toast.error(t('The seed must be a whole number.'))
      return
    }
    // Only what the caller touched is sent; everything else stays unset so the
    // provider's own defaults apply.
    const options: DesignVoiceOptions = {}
    if (isFish) {
      options.model_id = 'voice-design-1'
      options.reference_text = previewText.trim()
      options.language = language
      options.n = 3
      if (speed !== null) options.speed = speed
      if (numStep !== null) options.num_step = numStep
      if (instructGuidance !== null) {
        options.instruct_guidance_scale = instructGuidance
      }
    } else if (!remix && designModelId) {
      options.model_id = designModelId
    }
    if (guidance !== null) options.guidance_scale = guidance
    if (!isFish && loudness !== null) options.loudness = loudness
    if (seedValue !== undefined) options.seed = seedValue
    if (!isFish && enhance) options.should_enhance = true
    if (!isFish && qualityAllowed && quality !== null && quality !== 0.5) {
      options.quality = quality
    }
    if (!isFish && !remix && referenceAudio) {
      options.reference_audio_base64 = referenceAudio
      options.prompt_strength = promptStrength
    }
    setGenerating(true)
    try {
      const result = remix
        ? await previewRemixVoice(model, group, sourceId, description, {
            guidance_scale: options.guidance_scale,
            loudness: options.loudness,
            seed: options.seed,
          })
        : await previewDesignVoice(model, group, description, options)
      setPreviews(result.previews)
      setEffectiveDescription(result.description)
      setPreviewsLeft(result.previews_left)
      const first = result.previews[0]
      setSelectedId(workspace ? '' : (first?.generated_voice_id ?? ''))
      if (workspace) setAuditionId(first?.generated_voice_id ?? '')
      setName(
        (current) =>
          current.trim() || suggestName(result.description, t('My voice'))
      )
      if (result.previews.length === 0) {
        toast.error(
          t(
            'No preview came back. Try describing the voice a little differently.'
          )
        )
      }
    } catch (error) {
      await toastSpeechError(error)
    } finally {
      setGenerating(false)
    }
  }

  const save = async () => {
    if (busy || !selectedId || !name.trim()) return
    setSaving(true)
    try {
      // The preview knows the language it was generated in; storing it means
      // the picker shows a real language instead of "未知语言".
      const chosen = previews.find(
        (item) => item.generated_voice_id === selectedId
      )
      const created = await createDesignVoice(model, group, {
        name: name.trim(),
        description: effectiveDescription,
        generated_voice_id: selectedId,
        language: chosen?.language,
        ...(isFish
          ? {
              audio_base_64: chosen?.audio_base_64,
              reference_text: chosen?.text ?? previewText.trim(),
              design_signature: chosen?.signature,
              design_account_id: chosen?.account_id,
            }
          : {}),
      })
      if (workspace && !created.id) {
        toast.error(t('Request failed'))
        return
      }
      await onSaved(created.id)
      onOpenChange?.(false)
    } catch (error) {
      await toastSpeechError(error)
    } finally {
      setSaving(false)
    }
  }

  useEffect(() => {
    if (workspace && previews.length) previewHeadingRef.current?.focus()
  }, [previews, workspace])

  const promptLabel = remix
    ? t('How should it change?')
    : t('What should the voice sound like?')

  const title = remix ? t('Remix a voice') : t('Describe a voice')
  const formDescription = remix
    ? t(
        'Pick one of your official voices and describe how it should change. The original stays as it is.'
      )
    : t(
        'Type one sentence. We generate three takes and you save the one you like. No recording needed.'
      )
  const hasPreviews = previews.length > 0
  const GenerateIcon = hasPreviews ? RefreshCw : Sparkles
  let generateLabel = hasPreviews ? t('Try again') : t('Generate previews')
  if (generating && !hasPreviews) {
    generateLabel = t('Generating previews...')
  }
  const generateButton = (
    <Button
      variant={hasPreviews ? 'outline' : 'default'}
      disabled={!canGenerate}
      onClick={() => void generate()}
    >
      {generating ? (
        <Loader2 className='size-4 animate-spin' aria-hidden='true' />
      ) : (
        <GenerateIcon className='size-4' aria-hidden='true' />
      )}
      {generateLabel}
    </Button>
  )
  const saveButton = (
    <Button
      aria-describedby={workspace ? 'voice-design-save-note' : undefined}
      disabled={busy || !selectedId || !name.trim()}
      onClick={() => void save()}
    >
      {saving ? (
        <Loader2 className='size-4 animate-spin' aria-hidden='true' />
      ) : null}
      {saving ? t('Saving...') : t('Save this voice')}
    </Button>
  )

  const remixPicker = remix ? (
    <div className='space-y-2'>
      {workspace ? null : <Label>{t('Which voice?')}</Label>}
      {voices.length === 0 ? (
        <p className='text-muted-foreground text-xs'>
          {t(
            'No official voice to remix yet. Create one first, then come back.'
          )}
        </p>
      ) : (
        <Select
          value={sourceId}
          onValueChange={(next) => next && setSourceId(next)}
        >
          <SelectTrigger aria-label={t('Which voice?')}>
            <SelectValue placeholder={t('Pick one of your official voices')} />
          </SelectTrigger>
          <SelectContent>
            {voices.map((voice) => (
              <SelectItem key={voice.voice_id} value={voice.voice_id}>
                {voice.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      <p className='text-muted-foreground text-xs'>
        {t('Only voices you created on the official account can be remixed.')}
      </p>
    </div>
  ) : null

  const styleChips = (
    <div className='flex flex-wrap gap-1.5'>
      {(remix ? REMIX_CHIPS : DESIGN_CHIPS).map((chip) => {
        const active = splitDescription(description).includes(chip)
        return (
          <button
            key={chip}
            type='button'
            aria-pressed={active}
            className={cn(
              'rounded-full border px-2.5 py-1 text-xs transition-colors',
              active
                ? 'border-primary bg-primary/10 text-primary'
                : 'text-muted-foreground hover:border-foreground/30'
            )}
            onClick={() =>
              setDescription((current) => togglePhrase(current, chip))
            }
          >
            {chip}
          </button>
        )
      })}
    </div>
  )

  const modelItems = (isFish
    ? [{ value: 'voice-design-1', label: 'Voice Design' }]
    : DESIGN_MODELS
  ).map((option) => ({
    value: option.value,
    label: t(option.label),
  }))
  const designModelPicker = remix ? null : (
    <div className={workspace ? 'min-w-0' : 'space-y-2'}>
      <Label
        className={workspace ? 'sr-only' : undefined}
        htmlFor='voice-design-model'
      >
        {t('Generation model')}
      </Label>
      <Select
        items={workspace ? modelItems : undefined}
        value={designModelId}
        onValueChange={(next) => {
          if (!next) return
          setDesignModelId(next)
          // These knobs only exist on one model each.
          if (next !== 'eleven_multilingual_ttv_v2') setQuality(null)
          if (next !== 'eleven_ttv_v3') clearReference()
        }}
      >
        <SelectTrigger
          id='voice-design-model'
          size={workspace ? 'sm' : 'default'}
          className={
            workspace
              ? 'text-muted-foreground hover:bg-muted max-w-full gap-1 border-transparent bg-transparent px-1.5 text-xs shadow-none dark:bg-transparent'
              : undefined
          }
        >
          {workspace ? (
            <AudioLines className='size-3.5 shrink-0' aria-hidden='true' />
          ) : null}
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {modelItems.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )

  const advancedFields = (
    <>
      {remix || isFish ? null : (
        <div className='space-y-2'>
          <Label htmlFor='voice-design-reference'>
            {t('Reference recording (optional)')}
          </Label>
          <input
            ref={fileRef}
            accept='audio/*'
            className='hidden'
            id='voice-design-reference'
            type='file'
            onChange={(event) => pickReference(event.target.files?.[0] ?? null)}
          />
          {referenceName ? (
            <div className='flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm'>
              <span className='truncate'>{referenceName}</span>
              <Button
                size='sm'
                type='button'
                variant='ghost'
                onClick={clearReference}
              >
                {t('Remove')}
              </Button>
            </div>
          ) : (
            <Button
              className='w-full'
              type='button'
              variant='outline'
              onClick={() => fileRef.current?.click()}
            >
              <Upload className='size-4' />
              {t('Choose a recording (under 8 MB)')}
            </Button>
          )}
          <p className='text-muted-foreground text-xs'>
            {t(
              'A short clip of the voice you want to copy. It is only used for this preview and is never saved.'
            )}
          </p>
          {referenceAudio ? (
            <div className='space-y-2'>
              <div className='flex items-center justify-between text-sm'>
                <Label>{t('Follow the recording')}</Label>
                <span className='text-muted-foreground tabular-nums'>
                  {Math.round(promptStrength * 100)}%
                </span>
              </div>
              <Slider
                max={1}
                min={0}
                step={0.05}
                value={[promptStrength]}
                onValueChange={(next) => {
                  const first = Array.isArray(next) ? next[0] : next
                  if (typeof first === 'number') setPromptStrength(first)
                }}
              />
              <p className='text-muted-foreground text-xs'>
                {t(
                  'Higher follows the recording more closely; lower follows your description more.'
                )}
              </p>
            </div>
          ) : null}
        </div>
      )}

      {workspace ? null : designModelPicker}

      <div className='grid grid-cols-1 gap-4 sm:grid-cols-2'>
        <div className='space-y-2'>
          <div className='flex items-center justify-between text-sm'>
            <Label>{t('Description strength')}</Label>
            <span className='text-muted-foreground tabular-nums'>
              {guidance ?? '–'}
            </span>
          </div>
          <Slider
            max={100}
            min={0}
            step={1}
            value={[guidance ?? 50]}
            onValueChange={(next) => {
              const first = Array.isArray(next) ? next[0] : next
              if (typeof first === 'number') setGuidance(first)
            }}
          />
          <p className='text-muted-foreground text-xs'>
            {t('Higher sticks closer to the description.')}
          </p>
        </div>

        {isFish ? (
          <>
            <div className='space-y-2'>
              <div className='flex items-center justify-between text-sm'>
                <Label>{t('Speed')}</Label>
                <span className='text-muted-foreground tabular-nums'>
                  {speed ?? '–'}
                </span>
              </div>
              <Slider
                max={3}
                min={0.5}
                step={0.05}
                value={[speed ?? 1]}
                onValueChange={(next) => {
                  const first = Array.isArray(next) ? next[0] : next
                  if (typeof first === 'number') setSpeed(first)
                }}
              />
            </div>
            <div className='space-y-2'>
              <div className='flex items-center justify-between text-sm'>
                <Label>{t('Steps')}</Label>
                <span className='text-muted-foreground tabular-nums'>
                  {numStep ?? '–'}
                </span>
              </div>
              <Slider
                max={128}
                min={1}
                step={1}
                value={[numStep ?? 32]}
                onValueChange={(next) => {
                  const first = Array.isArray(next) ? next[0] : next
                  if (typeof first === 'number') setNumStep(first)
                }}
              />
            </div>
          </>
        ) : (
          <div className='space-y-2'>
            <div className='flex items-center justify-between text-sm'>
              <Label>{t('Loudness')}</Label>
              <span className='text-muted-foreground tabular-nums'>
                {loudness ?? '–'}
              </span>
            </div>
            <Slider
              max={1}
              min={-1}
              step={0.05}
              value={[loudness ?? 0]}
              onValueChange={(next) => {
                const first = Array.isArray(next) ? next[0] : next
                if (typeof first === 'number') setLoudness(first)
              }}
            />
          </div>
        )}

        {qualityAllowed ? (
          <div className='space-y-2'>
            <div className='flex items-center justify-between text-sm'>
              <Label>{t('Quality')}</Label>
              <span className='text-muted-foreground tabular-nums'>
                {quality ?? 0.5}
              </span>
            </div>
            <Slider
              max={1}
              min={0}
              step={0.05}
              value={[quality ?? 0.5]}
              onValueChange={(next) => {
                const first = Array.isArray(next) ? next[0] : next
                if (typeof first === 'number') setQuality(first)
              }}
            />
          </div>
        ) : null}

        <div className='space-y-2'>
          <Label htmlFor='voice-design-seed'>{t('Fixed seed')}</Label>
          <Input
            id='voice-design-seed'
            inputMode='numeric'
            placeholder={t('Random each time')}
            value={seed}
            onChange={(event) =>
              setSeed(event.target.value.replaceAll(/[^\d]/g, ''))
            }
          />
        </div>
      </div>

      {isFish ? null : (
        <label className='flex items-center gap-2 text-sm'>
          <input
            checked={enhance}
            type='checkbox'
            onChange={(event) => setEnhance(event.target.checked)}
          />
          {t('Let the site expand a short description')}
        </label>
      )}
    </>
  )

  const editor = (
    <>
      {!inOfficialGroup ? (
        <div className='rounded-lg border border-amber-300/60 bg-amber-50 p-3 text-sm dark:border-amber-500/40 dark:bg-amber-500/10'>
          <p>
            {t(
              'Design voices live on the official account, so this only works in the 语音-官方 group.'
            )}
          </p>
          {onSwitchGroup ? (
            <Button
              className='mt-2'
              size='sm'
              variant='outline'
              onClick={() => onSwitchGroup(OFFICIAL_VOICE_GROUP)}
            >
              {t('Switch to 语音-官方')}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className={cn('grid grid-cols-2 gap-2', isFish && 'grid-cols-1')}>
        <Button
          size='sm'
          variant={mode === 'design' ? 'default' : 'outline'}
          onClick={() => changeMode('design')}
        >
          {t('Create from a description')}
        </Button>
        {isFish ? null : (
          <Button
            size='sm'
            variant={remix ? 'default' : 'outline'}
            disabled={!remixAvailable}
            onClick={() => changeMode('remix')}
          >
            {t('Remix my voice')}
          </Button>
        )}
      </div>

      {remixPicker}

      <div className='space-y-2'>
        <Label htmlFor='voice-design-description'>{promptLabel}</Label>
        <textarea
          id='voice-design-description'
          className='border-input bg-background focus-visible:ring-ring min-h-24 w-full resize-y rounded-md border px-3 py-2 text-sm focus-visible:ring-2 focus-visible:outline-none'
          maxLength={1000}
          placeholder={
            remix
              ? t(
                  'For example: keep the slow pace, but make it younger and warmer.'
                )
              : t(
                  'For example: a low, gentle adult male voice, like a late-night radio host, speaking slowly.'
                )
          }
          value={description}
          onChange={(event) => setDescription(event.target.value)}
        />
        {styleChips}
        <p className='text-muted-foreground text-xs'>
          {t('Tap a style to add it to the description.')} {previewHint}
        </p>
      </div>

      {isFish ? (
        <div className='grid gap-3 sm:grid-cols-[1fr_10rem]'>
          <div className='space-y-2'>
            <Label htmlFor='voice-design-preview-text'>{t('Preview text')}</Label>
            <Textarea
              id='voice-design-preview-text'
              maxLength={300}
              value={previewText}
              onChange={(event) => setPreviewText(event.target.value)}
            />
          </div>
          <div className='space-y-2'>
            <Label htmlFor='voice-design-language'>{t('Language')}</Label>
            <Select value={language} onValueChange={(next) => next && setLanguage(next)}>
              <SelectTrigger id='voice-design-language'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[
                  ['zh', '中文'],
                  ['en', 'English'],
                  ['ja', '日本語'],
                  ['ko', '한국어'],
                  ['es', 'Español'],
                  ['fr', 'Français'],
                ].map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      ) : null}

      <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
        <CollapsibleTrigger className='text-muted-foreground flex w-full items-center justify-between rounded-md border px-3 py-2 text-sm'>
          {t('More options (optional)')}
          <ChevronDown
            className={cn(
              'size-4 transition-transform',
              advancedOpen && 'rotate-180'
            )}
          />
        </CollapsibleTrigger>
        <CollapsibleContent className='space-y-4 pt-3'>
          {advancedFields}
        </CollapsibleContent>
      </Collapsible>
    </>
  )

  const TakeList = workspace ? 'ol' : 'div'
  const TakeRow = workspace ? 'li' : 'div'
  const takes = hasPreviews ? (
    <div className='space-y-2'>
      <p className='text-sm font-medium'>{t('Pick one to save')}</p>
      <TakeList className='space-y-2'>
        {previews.map((preview, index) => {
          const chosen = preview.generated_voice_id === selectedId
          const auditioning = preview.generated_voice_id === auditionId
          const takeName = t('Take {{n}}', { n: index + 1 })
          const playerId = `voice-design-take-player-${index}`
          return (
            <TakeRow
              key={preview.generated_voice_id}
              className={cn(
                workspace
                  ? 'rounded-xl border px-3 py-2'
                  : 'rounded-lg border p-3',
                chosen && 'border-primary ring-primary/30 ring-2'
              )}
            >
              <div
                className={cn(
                  'flex items-center justify-between gap-2',
                  workspace ? 'flex-wrap' : 'mb-2'
                )}
              >
                <span className='flex items-center gap-2 text-sm font-medium'>
                  {workspace ? (
                    <span
                      aria-hidden='true'
                      className={cn(
                        'flex size-6 items-center justify-center rounded-full text-xs tabular-nums',
                        chosen
                          ? 'bg-foreground text-background'
                          : 'bg-muted text-muted-foreground'
                      )}
                    >
                      {index + 1}
                    </span>
                  ) : null}
                  {takeName}
                </span>
                <div className='flex flex-wrap items-center justify-end gap-2'>
                  {workspace ? (
                    <Button
                      size='sm'
                      variant='ghost'
                      aria-label={`${t('Preview')} ${takeName}`}
                      aria-controls={playerId}
                      aria-expanded={auditioning}
                      onClick={() =>
                        setAuditionId(
                          auditioning ? '' : preview.generated_voice_id
                        )
                      }
                    >
                      {t('Preview')}
                    </Button>
                  ) : null}
                  <Button
                    size='sm'
                    variant={chosen ? 'default' : 'outline'}
                    disabled={busy}
                    aria-pressed={chosen}
                    onClick={() => setSelectedId(preview.generated_voice_id)}
                  >
                    {chosen ? t('Selected') : t('Use this take')}
                  </Button>
                </div>
              </div>
              {workspace ? (
                <div
                  id={playerId}
                  hidden={!auditioning}
                  className='mt-1.5 border-t py-1.5'
                >
                  {auditioning ? (
                    <CreatorAudioPlayer
                      src={previewSource(preview)}
                      title={takeName}
                      className='rounded-none border-0 p-0 [&>p]:sr-only'
                    />
                  ) : null}
                </div>
              ) : (
                // A preview is generated audio with no transcript to caption.
                <audio
                  className='w-full'
                  controls
                  src={previewSource(preview)}
                />
              )}
            </TakeRow>
          )
        })}
      </TakeList>

      <div className={workspace ? 'grid gap-2 pt-1' : 'space-y-2 pt-2'}>
        <div className={workspace ? 'space-y-1.5' : 'space-y-2'}>
          <Label htmlFor='voice-design-name'>{t('Voice name')}</Label>
          <div
            className={workspace ? 'flex flex-wrap items-end gap-2' : undefined}
          >
            <Input
              className={workspace ? 'min-w-28 flex-1' : undefined}
              id='voice-design-name'
              maxLength={40}
              placeholder={t('e.g. My narrator')}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            {workspace ? saveButton : null}
          </div>
        </div>
        <p
          id={workspace ? 'voice-design-save-note' : undefined}
          className='text-muted-foreground text-xs'
        >
          {t(
            'Saving uses one official voice slot (two per person, shared with recording clones). A design voice is never put away automatically; delete it when you no longer need it.'
          )}
        </p>
      </div>
    </div>
  ) : null

  const starters = remix ? (
    <section
      aria-labelledby='voice-design-starters-heading'
      className='space-y-2.5'
    >
      <h2
        id='voice-design-starters-heading'
        className='text-muted-foreground px-1 text-xs font-medium'
      >
        {t('Quick tweaks')}
      </h2>
      {styleChips}
    </section>
  ) : (
    <section
      aria-labelledby='voice-design-starters-heading'
      className='space-y-2.5'
    >
      <h2
        id='voice-design-starters-heading'
        className='text-muted-foreground px-1 text-xs font-medium'
      >
        {t('Start from an example')}
      </h2>
      <ul className='grid grid-cols-1 gap-2 sm:grid-cols-2'>
        {DESIGN_EXAMPLES.map((example) => {
          const Icon = example.icon
          const prompt = t(example.prompt)
          const active = description.trim() === prompt
          return (
            <li key={example.title}>
              <button
                type='button'
                aria-pressed={active}
                disabled={busy}
                className={cn(
                  'bg-card hover:bg-muted/40 hover:border-foreground/20 focus-visible:outline-ring flex h-full w-full items-start gap-3 rounded-xl border p-3 text-start transition-colors outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid disabled:opacity-60',
                  active && 'border-foreground/40 bg-muted/50'
                )}
                onClick={() => {
                  setDescription(prompt)
                  promptRef.current?.focus()
                }}
              >
                <span className='anx-icon-tile flex size-8 shrink-0 items-center justify-center rounded-lg'>
                  <Icon
                    aria-hidden='true'
                    className='size-4'
                    strokeWidth={1.75}
                  />
                </span>
                <span className='min-w-0'>
                  <span className='block text-sm font-medium'>
                    {t(example.title)}
                  </span>
                  <span className='text-muted-foreground mt-0.5 line-clamp-2 block text-xs leading-relaxed'>
                    {prompt}
                  </span>
                </span>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )

  if (workspace) {
    return (
      <div
        className={cn(
          'flex flex-1 flex-col',
          hasPreviews
            ? 'gap-4 pt-6 sm:pt-8'
            : 'gap-6 pt-[clamp(2rem,10svh,5rem)] pb-10 sm:pt-[clamp(2.5rem,14svh,8rem)]'
        )}
      >
        {hasPreviews ? (
          <section
            aria-labelledby='voice-design-preview-heading'
            aria-busy={generating}
            className='space-y-3'
          >
            <h2
              ref={previewHeadingRef}
              id='voice-design-preview-heading'
              tabIndex={-1}
              className='font-semibold outline-none'
            >
              {t('Preview')}
            </h2>
            {takes}
          </section>
        ) : (
          <div className='anx-rise flex flex-col items-center gap-4 text-center'>
            {hero}
            <ToggleGroup
              aria-label={t('Voice design mode')}
              className='bg-muted rounded-full p-0.5'
              size='sm'
              spacing={1}
              value={[mode]}
              onValueChange={(values) => {
                const next = values[0]
                if (next === 'design' || next === 'remix') changeMode(next)
              }}
            >
              <ToggleGroupItem
                value='design'
                className='data-[pressed]:bg-background rounded-full px-3 data-[pressed]:shadow-sm'
              >
                <Sparkles aria-hidden='true' />
                {t('Create from a description')}
              </ToggleGroupItem>
              {isFish ? null : (
                <ToggleGroupItem
                  value='remix'
                  disabled={!remixAvailable}
                  className='data-[pressed]:bg-background rounded-full px-3 data-[pressed]:shadow-sm'
                >
                  <RefreshCw aria-hidden='true' />
                  {t('Remix my voice')}
                </ToggleGroupItem>
              )}
            </ToggleGroup>
            <h1 className='text-2xl leading-tight font-medium tracking-tight text-balance sm:text-[1.75rem]'>
              {remix ? promptLabel : t('What voice would you like to create?')}
            </h1>
          </div>
        )}
        <section
          aria-label={title}
          className={cn(
            'min-w-0',
            hasPreviews && 'bg-background pb-4 sm:sticky sm:bottom-0 sm:mt-auto'
          )}
        >
          <form
            className='bg-card focus-within:ring-ring/25 rounded-2xl border p-2.5 shadow-lg shadow-black/10 transition-shadow focus-within:ring-1'
            onSubmit={(event) => {
              event.preventDefault()
              void generate()
            }}
          >
            <fieldset disabled={busy} className='min-w-0 space-y-1'>
              {remix ? <div className='px-1 pt-1'>{remixPicker}</div> : null}
              <Textarea
                ref={promptRef}
                aria-label={promptLabel}
                aria-describedby={
                  showPromptHint ? 'voice-design-prompt-note' : undefined
                }
                className='max-h-36 min-h-16 resize-none border-0 bg-transparent px-1.5 pt-2 shadow-none focus-visible:ring-0 dark:bg-transparent'
                maxLength={1000}
                placeholder={remix ? promptLabel : `${title}…`}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
              {showPromptHint || previewsLeft !== null ? (
                <div className='text-muted-foreground flex flex-wrap items-start gap-x-3 gap-y-1 px-1.5 text-xs'>
                  {showPromptHint ? (
                    <p id='voice-design-prompt-note'>
                      {t('Enter at least {{count}} characters', {
                        count: MIN_DESCRIPTION_LENGTH,
                      })}
                    </p>
                  ) : null}
                  {previewsLeft !== null ? (
                    <p className='ms-auto tabular-nums'>{previewHint}</p>
                  ) : null}
                </div>
              ) : null}
              <div className='grid grid-cols-[minmax(0,1fr)_auto] items-end gap-1.5'>
                <div className='flex min-w-0 flex-wrap items-center gap-1'>
                  {designModelPicker}
                  <Popover open={advancedOpen} onOpenChange={setAdvancedOpen}>
                    <PopoverTrigger
                      aria-label={t('Settings')}
                      title={t('Settings')}
                      render={
                        <Button
                          className='text-muted-foreground'
                          size='sm'
                          variant='ghost'
                          type='button'
                        />
                      }
                    >
                      <SlidersHorizontal aria-hidden='true' />
                      <span aria-hidden='true' className='max-[360px]:hidden'>
                        {t('Settings')}
                      </span>
                    </PopoverTrigger>
                    <PopoverContent
                      aria-label={t('Settings')}
                      align='start'
                      className='max-h-[min(24rem,60dvh)] w-[min(24rem,calc(100vw-2rem))] overflow-y-auto p-4'
                    >
                      <fieldset disabled={busy} className='min-w-0 space-y-4'>
                        {advancedFields}
                        {remix ? null : (
                          <div className='space-y-2'>
                            <p className='text-muted-foreground text-xs'>
                              {t('Tap a style to add it to the description.')}
                            </p>
                            {styleChips}
                          </div>
                        )}
                      </fieldset>
                    </PopoverContent>
                  </Popover>
                </div>
                <Button
                  type='submit'
                  size='sm'
                  className='min-h-11 rounded-full px-3 sm:size-8 sm:min-h-0 sm:p-0'
                  aria-label={t('Generate')}
                  title={t('Generate')}
                  disabled={!canGenerate}
                >
                  {generating ? (
                    <Matrix
                      rows={7}
                      cols={7}
                      size={1.5}
                      gap={0.75}
                      autoplay={!reduceMotion}
                      aria-hidden='true'
                    />
                  ) : (
                    <ArrowUp className='size-4' aria-hidden='true' />
                  )}
                  <span aria-hidden='true' className='sm:hidden'>
                    {t('Generate')}
                  </span>
                </Button>
              </div>
            </fieldset>
          </form>
          <p role='status' className='sr-only'>
            {generating ? t('Generating previews...') : ''}
          </p>
        </section>
        {hasPreviews ? null : starters}
      </div>
    )
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && saving) return
        onOpenChange?.(next)
      }}
      title={title}
      description={formDescription}
      contentClassName='sm:max-w-lg'
      bodyClassName='space-y-4'
      footer={
        <>
          <Button variant='outline' onClick={() => onOpenChange?.(false)}>
            {t('Cancel')}
          </Button>
          {generateButton}
          {hasPreviews ? saveButton : null}
        </>
      }
    >
      {editor}
      {takes}
    </Dialog>
  )
}
