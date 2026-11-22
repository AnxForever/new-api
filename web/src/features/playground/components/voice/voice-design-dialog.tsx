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
import { ChevronDown, Loader2, RefreshCw, Sparkles, Upload } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { cn } from '@/lib/utils'

import {
  createDesignVoice,
  describeSpeechError,
  previewDesignVoice,
  previewRemixVoice,
  type DesignVoiceOptions,
} from '../../api'
import { OFFICIAL_VOICE_GROUP } from '../../lib/voice/voice-model-options'
import type { DesignVoicePreview } from '../../types'

interface VoiceDesignDialogProps {
  open: boolean
  model: string
  group: string
  /** The caller's own usable official voices, eligible for remixing. */
  voices: Array<{ voice_id: string; name: string }>
  /** When set, open straight into remix mode with this voice selected. */
  remixVoiceId?: string
  onSwitchGroup?: (group: string) => void
  onOpenChange: (open: boolean) => void
  /** Reload the catalog and select the new voice. */
  onSaved: (voiceId: string) => Promise<void> | void
}

type DesignMode = 'design' | 'remix'

// The two generation models are not interchangeable: v3 is the current one and
// the only one that accepts a reference recording, v2 is the only one with the
// "quality" knob (and is what the provider used before v3 existed).
const DESIGN_MODELS = [
  { value: 'eleven_ttv_v3', label: 'Standard (recommended)' },
  { value: 'eleven_multilingual_ttv_v2', label: 'Classic v2 (has a quality knob)' },
]

// Reference recordings are sent inline as base64; anything past ~8 MB of input
// audio would be rejected by the server anyway.
const REFERENCE_MAX_BYTES = 8 << 20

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
  model,
  group,
  voices,
  remixVoiceId,
  onSwitchGroup,
  onOpenChange,
  onSaved,
}: VoiceDesignDialogProps) {
  const { t } = useTranslation()
  const [mode, setMode] = useState<DesignMode>('design')
  const [sourceId, setSourceId] = useState('')
  const [description, setDescription] = useState('')
  const [previews, setPreviews] = useState<DesignVoicePreview[]>([])
  const [effectiveDescription, setEffectiveDescription] = useState('')
  const [previewsLeft, setPreviewsLeft] = useState<number | null>(null)
  const [selectedId, setSelectedId] = useState('')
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
  const fileRef = useRef<HTMLInputElement | null>(null)

  const inOfficialGroup = group === OFFICIAL_VOICE_GROUP
  const tooShort = [...description.trim()].length < 8
  const remix = mode === 'remix'
  const missingSource = remix && !sourceId
  // Remix always runs on the account's own model, and `quality` only exists on
  // v2; both checks mirror what the server enforces.
  const qualityAllowed = !remix && designModelId === 'eleven_multilingual_ttv_v2'

  let previewHint = t('One sentence is enough — no recording needed.')
  if (previewsLeft !== null) {
    previewHint = t('Previews left today: {{n}}', { n: previewsLeft })
  } else if (remix) {
    previewHint = t(
      'The original voice is not changed; saving creates a new one.'
    )
  }

  const reset = () => {
    setSourceId('')
    setDescription('')
    setPreviews([])
    setEffectiveDescription('')
    setPreviewsLeft(null)
    setSelectedId('')
    setName('')
    setGenerating(false)
    setSaving(false)
    setAdvancedOpen(false)
    setDesignModelId(DESIGN_MODELS[0].value)
    setGuidance(null)
    setLoudness(null)
    setSeed('')
    setQuality(null)
    setEnhance(false)
    setReferenceName('')
    setReferenceAudio('')
    setPromptStrength(0.5)
    if (fileRef.current) fileRef.current.value = ''
  }

  const changeMode = (next: DesignMode) => {
    if (next === mode) return
    setMode(next)
    // Previews belong to what produced them (a description or a source voice).
    setPreviews([])
    setEffectiveDescription('')
    setSelectedId('')
    setPreviewsLeft(null)
  }

  useEffect(() => {
    if (!open) reset()
  }, [open])

  // Opening from a voice card goes straight to remixing that voice; opening
  // from the section button starts a fresh description.
  useEffect(() => {
    if (!open) return
    setMode(remixVoiceId ? 'remix' : 'design')
    setSourceId(remixVoiceId ?? '')
    setDescription('')
    setPreviews([])
    setEffectiveDescription('')
    setSelectedId('')
    setPreviewsLeft(null)
  }, [open, remixVoiceId])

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
        binary += String.fromCharCode(
          ...bytes.subarray(offset, offset + chunk)
        )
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
    if (!inOfficialGroup || missingSource) return
    const seedValue = seed.trim() === '' ? undefined : Number(seed)
    if (seedValue !== undefined && !Number.isInteger(seedValue)) {
      toast.error(t('The seed must be a whole number.'))
      return
    }
    // Only what the caller touched is sent; everything else stays unset so the
    // provider's own defaults apply.
    const options: DesignVoiceOptions = {}
    if (!remix && designModelId) options.model_id = designModelId
    if (guidance !== null) options.guidance_scale = guidance
    if (loudness !== null) options.loudness = loudness
    if (seedValue !== undefined) options.seed = seedValue
    if (enhance) options.should_enhance = true
    if (qualityAllowed && quality !== null && quality !== 0.5) {
      options.quality = quality
    }
    if (!remix && referenceAudio) {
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
      setSelectedId(first?.generated_voice_id ?? '')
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
      toast.error(await describeSpeechError(error))
    } finally {
      setGenerating(false)
    }
  }

  const save = async () => {
    if (!selectedId || !name.trim()) return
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
      })
      await onSaved(created.id)
      onOpenChange(false)
    } catch (error) {
      toast.error(await describeSpeechError(error))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && saving) return
        onOpenChange(next)
      }}
      title={remix ? t('Remix a voice') : t('Describe a voice')}
      description={
        remix
          ? t(
              'Pick one of your official voices and describe how it should change. The original stays as it is.'
            )
          : t(
              'Type one sentence. We generate three takes and you save the one you like. No recording needed.'
            )
      }
      contentClassName='sm:max-w-lg'
      bodyClassName='space-y-4'
      footer={
        <>
          <Button variant='outline' onClick={() => onOpenChange(false)}>
            {t('Cancel')}
          </Button>
          {previews.length === 0 ? (
            <Button
              disabled={
                generating ||
                tooShort ||
                missingSource ||
                !inOfficialGroup ||
                !model
              }
              onClick={() => void generate()}
            >
              {generating ? (
                <Loader2 className='size-4 animate-spin' />
              ) : (
                <Sparkles className='size-4' />
              )}
              {generating
                ? t('Generating previews...')
                : t('Generate previews')}
            </Button>
          ) : (
            <>
              <Button
                variant='outline'
                disabled={
                  generating ||
                  tooShort ||
                  missingSource ||
                  !inOfficialGroup ||
                  !model ||
                  (previewsLeft !== null && previewsLeft <= 0)
                }
                onClick={() => void generate()}
              >
                {generating ? (
                  <Loader2 className='size-4 animate-spin' />
                ) : (
                  <RefreshCw className='size-4' />
                )}
                {t('Try again')}
              </Button>
              <Button
                disabled={saving || !selectedId || !name.trim()}
                onClick={() => void save()}
              >
                {saving ? <Loader2 className='size-4 animate-spin' /> : null}
                {saving ? t('Saving...') : t('Save this voice')}
              </Button>
            </>
          )}
        </>
      }
    >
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

      <div className='grid grid-cols-2 gap-2'>
        <Button
          size='sm'
          variant={mode === 'design' ? 'default' : 'outline'}
          onClick={() => changeMode('design')}
        >
          {t('Create from a description')}
        </Button>
        <Button
          size='sm'
          variant={remix ? 'default' : 'outline'}
          onClick={() => changeMode('remix')}
        >
          {t('Remix my voice')}
        </Button>
      </div>

      {remix ? (
        <div className='space-y-2'>
          <Label>{t('Which voice?')}</Label>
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
                <SelectValue
                  placeholder={t('Pick one of your official voices')}
                />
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
            {t(
              'Only voices you created on the official account can be remixed.'
            )}
          </p>
        </div>
      ) : null}

      <div className='space-y-2'>
        <Label htmlFor='voice-design-description'>
          {remix
            ? t('How should it change?')
            : t('What should the voice sound like?')}
        </Label>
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
        <p className='text-muted-foreground text-xs'>
          {t('Tap a style to add it to the description.')} {previewHint}
        </p>
      </div>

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
          {remix ? null : (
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
                onChange={(event) =>
                  pickReference(event.target.files?.[0] ?? null)
                }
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

          {remix ? null : (
            <div className='space-y-2'>
              <Label htmlFor='voice-design-model'>{t('Generation model')}</Label>
              <Select
                value={designModelId}
                onValueChange={(next) => {
                  if (!next) return
                  setDesignModelId(next)
                  // These knobs only exist on one model each.
                  if (next !== 'eleven_multilingual_ttv_v2') setQuality(null)
                  if (next !== 'eleven_ttv_v3') clearReference()
                }}
              >
                <SelectTrigger id='voice-design-model'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {DESIGN_MODELS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {t(option.label)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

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

          <label className='flex items-center gap-2 text-sm'>
            <input
              checked={enhance}
              type='checkbox'
              onChange={(event) => setEnhance(event.target.checked)}
            />
            {t('Let the site expand a short description')}
          </label>
        </CollapsibleContent>
      </Collapsible>

      {previews.length > 0 ? (
        <div className='space-y-2'>
          <p className='text-sm font-medium'>{t('Pick one to save')}</p>
          {previews.map((preview, index) => {
            const chosen = preview.generated_voice_id === selectedId
            return (
              <div
                key={preview.generated_voice_id}
                className={cn(
                  'rounded-lg border p-3',
                  chosen && 'border-primary ring-primary/30 ring-2'
                )}
              >
                <div className='mb-2 flex items-center justify-between gap-2'>
                  <span className='text-sm font-medium'>
                    {t('Take {{n}}', { n: index + 1 })}
                  </span>
                  <Button
                    size='sm'
                    variant={chosen ? 'default' : 'outline'}
                    onClick={() => setSelectedId(preview.generated_voice_id)}
                  >
                    {chosen ? t('Selected') : t('Use this take')}
                  </Button>
                </div>
                {/* A preview is generated audio with no transcript to caption. */}
                <audio
                  className='w-full'
                  controls
                  src={previewSource(preview)}
                />
              </div>
            )
          })}

          <div className='space-y-2 pt-2'>
            <Label htmlFor='voice-design-name'>{t('Voice name')}</Label>
            <Input
              id='voice-design-name'
              maxLength={40}
              placeholder={t('e.g. My narrator')}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            <p className='text-muted-foreground text-xs'>
              {t(
                'Saving uses one official voice slot (two per person, shared with recording clones). A design voice is never put away automatically; delete it when you no longer need it.'
              )}
            </p>
          </div>
        </div>
      ) : null}
    </Dialog>
  )
}
