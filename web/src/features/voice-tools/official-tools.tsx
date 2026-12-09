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
import { Copy, Download, Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import {
  AudioPlayerButton,
  AudioPlayerDuration,
  AudioPlayerProgress,
  AudioPlayerProvider,
  AudioPlayerSpeed,
  AudioPlayerTime,
} from '@/components/ui/audio-player'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { ShimmeringText } from '@/components/ui/shimmering-text'
import { Slider } from '@/components/ui/slider'
import { Textarea } from '@/components/ui/textarea'

import {
  alignTranscript,
  checkWatermark,
  createMusic,
  createSoundEffect,
  createVoiceDesignPreviews,
  createVoiceFromDesign,
  isolateAudio,
  type ForcedAlignmentCharacter,
  type OfficialVoiceDesignPreview,
  type WatermarkCheckResult,
  type WatermarkDetails,
} from './api'

interface GeneratedAudio {
  blob: Blob
  url: string
}

function downloadAudio(audio: GeneratedAudio, filename: string) {
  const link = document.createElement('a')
  link.href = audio.url
  link.download = filename
  link.click()
}

function AudioResult(props: { audio: GeneratedAudio; filename: string }) {
  const { t } = useTranslation()
  const item = { id: props.audio.url, src: props.audio.url }
  return (
    <AudioPlayerProvider>
      <div className='bg-muted/40 flex flex-wrap items-center gap-2.5 rounded-2xl border px-3.5 py-2.5'>
        <AudioPlayerButton
          className='size-9 shrink-0 rounded-full'
          item={item}
          pauseLabel={t('Pause')}
          playLabel={t('Play')}
        />
        <div className='flex min-w-44 flex-1 items-center gap-2'>
          <AudioPlayerTime item={item} />
          <AudioPlayerProgress item={item} />
          <AudioPlayerDuration item={item} />
        </div>
        <AudioPlayerSpeed
          label={t('Playback speed')}
          normalLabel={t('Normal')}
        />
        <Button
          size='sm'
          variant='outline'
          onClick={() => downloadAudio(props.audio, props.filename)}
        >
          <Download className='size-4' aria-hidden='true' />
          {t('Download')}
        </Button>
      </div>
    </AudioPlayerProvider>
  )
}

function useGeneratedAudio() {
  const [audio, setAudio] = useState<GeneratedAudio | null>(null)
  useEffect(() => {
    if (!audio) return
    return () => URL.revokeObjectURL(audio.url)
  }, [audio])
  return [audio, setAudio] as const
}

export function OfficialSoundEffectPanel(props?: { scope?: 'admin' | 'user' }) {
  const scope = props?.scope ?? 'admin'
  const { t } = useTranslation()
  const [text, setText] = useState('')
  const [duration, setDuration] = useState('auto')
  const [influence, setInfluence] = useState(0.3)
  const [loop, setLoop] = useState(false)
  const [busy, setBusy] = useState(false)
  const [audio, setAudio] = useGeneratedAudio()

  const submit = async () => {
    if (!text.trim()) return
    setBusy(true)
    try {
      const blob = await createSoundEffect(
        {
          text: text.trim(),
          prompt_influence: influence,
          loop,
          ...(duration === 'auto'
            ? {}
            : { duration_seconds: Number(duration) }),
        },
        scope
      )
      setAudio({ blob, url: URL.createObjectURL(blob) })
      toast.success(t('Sound effect generated'))
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('Official sound effects')}</CardTitle>
        <CardDescription>
          {t(
            'Describe a sound in words. The official model returns a short MP3.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <div className='space-y-2'>
          <Label htmlFor='sfx-text'>{t('Sound description')}</Label>
          <Textarea
            id='sfx-text'
            placeholder={t('e.g. Heavy rain on a tin roof, distant thunder')}
            rows={3}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </div>
        <div className='flex flex-wrap items-end gap-4'>
          <div className='space-y-2'>
            <Label>{t('Duration (seconds)')}</Label>
            <NativeSelect
              className='w-32'
              value={duration}
              onChange={(event) => setDuration(event.target.value)}
            >
              <NativeSelectOption value='auto'>{t('Auto')}</NativeSelectOption>
              {[1, 3, 5, 10, 15, 22, 30].map((value) => (
                <NativeSelectOption key={value} value={String(value)}>
                  {value}s
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className='w-48 space-y-2'>
            <div className='flex items-center justify-between text-sm'>
              <Label>{t('Prompt influence')}</Label>
              <span className='text-muted-foreground tabular-nums'>
                {influence.toFixed(1)}
              </span>
            </div>
            <Slider
              max={1}
              min={0}
              step={0.1}
              value={[influence]}
              onValueChange={(next) => {
                const first = Array.isArray(next) ? next[0] : next
                if (typeof first === 'number') setInfluence(first)
              }}
            />
          </div>
          <label
            className='flex cursor-pointer items-center gap-2 pb-1.5 text-sm select-none'
            htmlFor='sfx-seamless-loop'
          >
            <Checkbox
              id='sfx-seamless-loop'
              checked={loop}
              onCheckedChange={(checked) => setLoop(checked === true)}
            />
            {t('Seamless loop')}
          </label>
        </div>
        <Button disabled={!text.trim() || busy} onClick={() => void submit()}>
          {busy ? <Loader2 className='size-4 animate-spin' /> : null}
          {t('Generate sound effect')}
        </Button>
        <p className='text-muted-foreground text-xs'>
          {t('Longer audio consumes more official credits.')}
        </p>
        {audio ? (
          <AudioResult audio={audio} filename='sound-effect.mp3' />
        ) : null}
      </CardContent>
    </Card>
  )
}

export function OfficialMusicPanel() {
  const { t } = useTranslation()
  const [prompt, setPrompt] = useState('')
  const [length, setLength] = useState('30000')
  const [instrumental, setInstrumental] = useState(true)
  const [busy, setBusy] = useState(false)
  const [audio, setAudio] = useGeneratedAudio()

  const submit = async () => {
    if (!prompt.trim()) return
    setBusy(true)
    try {
      const blob = await createMusic({
        prompt: prompt.trim(),
        music_length_ms: Number(length),
        force_instrumental: instrumental,
      })
      setAudio({ blob, url: URL.createObjectURL(blob) })
      toast.success(t('Music generated'))
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('Official music')}</CardTitle>
        <CardDescription>
          {t(
            'Describe the mood, genre and instruments. Music generation can take a minute or two.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <div className='space-y-2'>
          <Label htmlFor='music-prompt'>{t('Music description')}</Label>
          <Textarea
            id='music-prompt'
            placeholder={t(
              'e.g. Warm lo-fi piano with soft vinyl noise, calm and nostalgic'
            )}
            rows={3}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
          />
        </div>
        <div className='flex flex-wrap items-end gap-4'>
          <div className='space-y-2'>
            <Label>{t('Length')}</Label>
            <NativeSelect
              className='w-36'
              value={length}
              onChange={(event) => setLength(event.target.value)}
            >
              <NativeSelectOption value='10000'>
                {t('10 seconds')}
              </NativeSelectOption>
              <NativeSelectOption value='30000'>
                {t('30 seconds')}
              </NativeSelectOption>
              <NativeSelectOption value='60000'>
                {t('1 minute')}
              </NativeSelectOption>
              <NativeSelectOption value='120000'>
                {t('2 minutes')}
              </NativeSelectOption>
            </NativeSelect>
          </div>
          <label
            className='flex cursor-pointer items-center gap-2 pb-1.5 text-sm select-none'
            htmlFor='music-instrumental-only'
          >
            <Checkbox
              id='music-instrumental-only'
              checked={instrumental}
              onCheckedChange={(checked) => setInstrumental(checked === true)}
            />
            {t('Instrumental only')}
          </label>
        </div>
        <Button disabled={!prompt.trim() || busy} onClick={() => void submit()}>
          {busy ? <Loader2 className='size-4 animate-spin' /> : null}
          {t('Generate music')}
        </Button>
        <p className='text-muted-foreground text-xs'>
          {t('Longer audio consumes more official credits.')}
        </p>
        {audio ? <AudioResult audio={audio} filename='music.mp3' /> : null}
      </CardContent>
    </Card>
  )
}

export function OfficialAudioIsolationPanel(props?: {
  scope?: 'admin' | 'user'
}) {
  const scope = props?.scope ?? 'admin'
  const { t } = useTranslation()
  const [file, setFile] = useState<File | null>(null)
  const [sourceUrl, setSourceUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [audio, setAudio] = useGeneratedAudio()

  useEffect(() => {
    if (!file) {
      setSourceUrl('')
      return
    }
    const url = URL.createObjectURL(file)
    setSourceUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  const submit = async () => {
    if (!file) return
    setBusy(true)
    try {
      const blob = await isolateAudio(file, scope)
      setAudio({ blob, url: URL.createObjectURL(blob) })
      toast.success(t('Background noise removed'))
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('Audio isolation')}</CardTitle>
        <CardDescription>
          {t(
            'Upload a clip to strip background noise and music, keeping only the voice. The clip must be at least 5 seconds, and cleaning takes one to three minutes.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <div className='space-y-2'>
          <Label htmlFor='isolate-file'>{t('Audio file')}</Label>
          <Input
            id='isolate-file'
            accept='audio/*'
            type='file'
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
          />
        </div>
        {sourceUrl ? (
          <AudioPlayerProvider>
            <div className='bg-muted/30 flex items-center gap-2.5 rounded-2xl border px-3.5 py-2.5'>
              <AudioPlayerButton
                className='size-9 shrink-0 rounded-full'
                item={{ id: sourceUrl, src: sourceUrl }}
                pauseLabel={t('Pause')}
                playLabel={t('Play')}
              />
              <div className='flex min-w-0 flex-1 items-center gap-2'>
                <AudioPlayerTime item={{ id: sourceUrl, src: sourceUrl }} />
                <AudioPlayerProgress item={{ id: sourceUrl, src: sourceUrl }} />
                <AudioPlayerDuration item={{ id: sourceUrl, src: sourceUrl }} />
              </div>
              <AudioPlayerSpeed
                label={t('Playback speed')}
                normalLabel={t('Normal')}
              />
            </div>
          </AudioPlayerProvider>
        ) : null}
        <Button disabled={!file || busy} onClick={() => void submit()}>
          {busy ? <Loader2 className='size-4 animate-spin' /> : null}
          {busy ? (
            <ShimmeringText
              duration={2}
              startOnView={false}
              text={t('Cleaning, please wait…')}
            />
          ) : (
            t('Remove background noise')
          )}
        </Button>
        {audio ? <AudioResult audio={audio} filename='isolated.mp3' /> : null}
      </CardContent>
    </Card>
  )
}

export function OfficialForcedAlignmentPanel() {
  const { t } = useTranslation()
  const [file, setFile] = useState<File | null>(null)
  const [text, setText] = useState('')
  const [rows, setRows] = useState<ForcedAlignmentCharacter[]>([])
  const [busy, setBusy] = useState(false)

  const submit = async () => {
    if (!file || !text.trim()) return
    setBusy(true)
    try {
      const result = await alignTranscript(file, text.trim())
      setRows(result)
      if (!result.length) toast.error(t('No alignment returned'))
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const copy = async () => {
    await navigator.clipboard.writeText(JSON.stringify({ characters: rows }))
    toast.success(t('Copied'))
  }

  const first = rows[0]
  const last = rows.at(-1)
  const span =
    first && last ? `${first.start.toFixed(2)}s – ${last.end.toFixed(2)}s` : ''

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('Forced alignment')}</CardTitle>
        <CardDescription>
          {t(
            'Upload a clip and paste the exact script. The result gives every character its start and end time, which subtitle and karaoke tools need.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <div className='space-y-2'>
          <Label htmlFor='align-file'>{t('Audio file')}</Label>
          <Input
            id='align-file'
            accept='audio/*'
            type='file'
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
          />
        </div>
        <div className='space-y-2'>
          <Label htmlFor='align-text'>{t('Script')}</Label>
          <Textarea
            id='align-text'
            placeholder={t('Paste exactly what is said in the clip')}
            rows={4}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </div>
        <Button
          disabled={!file || !text.trim() || busy}
          onClick={() => void submit()}
        >
          {busy ? <Loader2 className='size-4 animate-spin' /> : null}
          {t('Align')}
        </Button>
        {rows.length ? (
          <div className='space-y-2 rounded-lg border p-3'>
            <div className='flex flex-wrap items-center justify-between gap-2 text-sm'>
              <span className='text-muted-foreground'>
                {t('{{count}} characters, {{span}}', {
                  count: rows.length,
                  span,
                })}
              </span>
              <Button size='sm' variant='outline' onClick={() => void copy()}>
                <Copy className='size-4' />
                {t('Copy JSON')}
              </Button>
            </div>
            <div className='max-h-72 overflow-auto'>
              <table className='w-full text-sm'>
                <tbody>
                  {rows.map((row) => (
                    <tr
                      // A repeated character sitting at the same timestamp is
                      // the only way to collide, and that would be a bug.
                      key={`${row.start}-${row.end}-${row.text}`}
                      className='border-b last:border-0'
                    >
                      <td className='py-1 pr-3 font-mono'>{row.text}</td>
                      <td className='text-muted-foreground py-1 text-right tabular-nums'>
                        {row.start.toFixed(2)} – {row.end.toFixed(2)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}

const DEFAULT_VOICE_DESIGN_SAMPLE =
  '你好，欢迎来到本站。这是一段用来试听音色的示例文本，你可以听听这个声音的音色、语速和情绪是否合适。如果喜欢这个声音，就把它保存下来，在音色工坊里使用。我们每天都会更新更多好用的声音，欢迎常来看看。谢谢你的支持，祝你使用愉快。'

export function OfficialVoiceDesignPanel() {
  const { t } = useTranslation()
  const [description, setDescription] = useState('')
  const [sample, setSample] = useState(DEFAULT_VOICE_DESIGN_SAMPLE)
  const [guidance, setGuidance] = useState(5)
  const [enhance, setEnhance] = useState(false)
  const [previews, setPreviews] = useState<OfficialVoiceDesignPreview[]>([])
  const [selected, setSelected] = useState<OfficialVoiceDesignPreview | null>(
    null
  )
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savedVoiceId, setSavedVoiceId] = useState('')

  const generate = async () => {
    if (description.trim().length < 20) {
      toast.error(t('The voice description needs at least 20 characters'))
      return
    }
    const sampleText = sample.trim() || DEFAULT_VOICE_DESIGN_SAMPLE
    if ([...sampleText].length < 100) {
      toast.error(t('The preview text needs at least 100 characters'))
      return
    }
    setBusy(true)
    setSavedVoiceId('')
    try {
      const items = await createVoiceDesignPreviews({
        voice_description: description.trim(),
        text: sampleText || undefined,
        guidance_scale: guidance,
        should_enhance: enhance,
      })
      setPreviews(items)
      setSelected(null)
      if (!items.length) toast.error(t('No previews returned'))
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const save = async () => {
    if (!selected) return
    if (!name.trim()) {
      toast.error(t('Please enter a voice name'))
      return
    }
    setSaving(true)
    try {
      const voice = await createVoiceFromDesign({
        voice_name: name.trim(),
        voice_description: description.trim(),
        generated_voice_id: selected.generated_voice_id,
      })
      setSavedVoiceId(voice.voice_id)
      toast.success(t('Voice saved to the official account'))
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const copyId = async () => {
    if (!savedVoiceId) return
    await navigator.clipboard.writeText(savedVoiceId)
    toast.success(t('Voice ID copied'))
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('Official Voice Design')}</CardTitle>
        <CardDescription>
          {t(
            'Describe a voice in words, listen to three previews, then save the one you like to the official account.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <div className='space-y-2'>
          <Label htmlFor='design-description'>{t('Voice description')}</Label>
          <Textarea
            id='design-description'
            placeholder={t(
              'e.g. A warm middle-aged woman with a slight southern accent, calm and reassuring'
            )}
            rows={3}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
          {/* The server rejects anything under 20 characters; without this
              line the only symptom is a disabled button with no reason. */}
          <p
            className={`text-xs ${
              [...description.trim()].length >= 20
                ? 'text-muted-foreground'
                : 'text-destructive'
            }`}
          >
            {t('At least 20 characters ({{count}}/20)', {
              count: [...description.trim()].length,
            })}
          </p>
        </div>
        <div className='space-y-2'>
          <Label htmlFor='design-sample'>
            {t('Preview text (optional, at least 100 characters)')}
          </Label>
          <Textarea
            id='design-sample'
            placeholder={t(
              'Leave empty to use the built-in sample. If you write your own, it must be at least 100 characters.'
            )}
            rows={2}
            value={sample}
            onChange={(event) => setSample(event.target.value)}
          />
        </div>
        <div className='flex flex-wrap items-end gap-4'>
          <div className='w-48 space-y-2'>
            <div className='flex items-center justify-between text-sm'>
              <Label>{t('Guidance')}</Label>
              <span className='text-muted-foreground tabular-nums'>
                {guidance}
              </span>
            </div>
            <Slider
              max={20}
              min={0}
              step={1}
              value={[guidance]}
              onValueChange={(next) => {
                const first = Array.isArray(next) ? next[0] : next
                if (typeof first === 'number') setGuidance(first)
              }}
            />
          </div>
          <label className='flex items-center gap-2 pb-1 text-sm'>
            <input
              checked={enhance}
              type='checkbox'
              onChange={(event) => setEnhance(event.target.checked)}
            />
            {t('Enhance short descriptions')}
          </label>
        </div>
        <Button
          disabled={description.trim().length < 20 || busy}
          onClick={() => void generate()}
        >
          {busy ? <Loader2 className='size-4 animate-spin' /> : null}
          {t('Generate previews')}
        </Button>

        {previews.length ? (
          <div className='grid gap-3 md:grid-cols-3'>
            {previews.map((preview, index) => (
              <div
                key={preview.generated_voice_id}
                className='space-y-2 rounded-lg border p-3'
              >
                <div className='text-sm font-medium'>
                  {t('Preview {{index}}', { index: index + 1 })}
                </div>
                <audio
                  className='w-full'
                  controls
                  src={`data:${preview.media_type || 'audio/mpeg'};base64,${preview.audio_base_64}`}
                />
                <Button
                  className='w-full'
                  size='sm'
                  variant={
                    selected?.generated_voice_id === preview.generated_voice_id
                      ? 'default'
                      : 'outline'
                  }
                  onClick={() => {
                    setSelected(preview)
                    setSavedVoiceId('')
                  }}
                >
                  {t('Choose this voice')}
                </Button>
              </div>
            ))}
          </div>
        ) : null}

        {selected ? (
          <div className='space-y-3 rounded-lg border p-3'>
            <div className='space-y-2'>
              <Label htmlFor='design-name'>{t('Voice name')}</Label>
              <Input
                id='design-name'
                placeholder={t('e.g. My narrator')}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <Button disabled={saving} onClick={() => void save()}>
              {saving ? <Loader2 className='size-4 animate-spin' /> : null}
              {t('Save to official account')}
            </Button>
          </div>
        ) : null}

        {savedVoiceId ? (
          <div className='flex flex-wrap items-center gap-2 rounded-lg border border-dashed p-3 text-sm'>
            <span>{t('Saved voice ID: {{id}}', { id: savedVoiceId })}</span>
            <Button size='sm' variant='outline' onClick={() => void copyId()}>
              <Copy className='size-4' />
              {t('Copy voice ID')}
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}

const WATERMARK_DETAIL_FIELDS: Array<{
  key: keyof WatermarkDetails
  label: string
}> = [
  { key: 'product', label: 'Product' },
  { key: 'model', label: 'Model' },
  { key: 'generated_at', label: 'Generated at' },
  { key: 'unique_id', label: 'Generation ID' },
]

export function OfficialWatermarkPanel() {
  const { t } = useTranslation()
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<WatermarkCheckResult | null>(null)

  const submit = async () => {
    if (!file) return
    setBusy(true)
    try {
      const next = await checkWatermark(file)
      setResult(next)
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const details = result?.details ?? null
  const rows = details
    ? WATERMARK_DETAIL_FIELDS.filter((field) => details[field.key])
    : []

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('Watermark check')}</CardTitle>
        <CardDescription>
          {t(
            'Upload a clip to detect an ElevenLabs watermark. A match also reveals the product and model that generated it.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <div className='space-y-2'>
          <Label htmlFor='watermark-file'>{t('Audio file')}</Label>
          <Input
            id='watermark-file'
            accept='audio/*'
            type='file'
            onChange={(event) => {
              setFile(event.target.files?.[0] ?? null)
              setResult(null)
            }}
          />
        </div>
        <Button disabled={!file || busy} onClick={() => void submit()}>
          {busy ? <Loader2 className='size-4 animate-spin' /> : null}
          {busy ? t('Checking, please wait…') : t('Check watermark')}
        </Button>
        {result ? (
          <div className='space-y-2 rounded-lg border p-3 text-sm'>
            <span className='font-medium'>
              {result.is_detected
                ? t('ElevenLabs watermark detected')
                : t('No ElevenLabs watermark detected')}
            </span>
            {rows.length ? (
              <dl className='grid gap-x-4 gap-y-1 sm:grid-cols-2'>
                {rows.map((field) => (
                  <div key={field.key} className='flex gap-2'>
                    <dt className='text-muted-foreground'>{t(field.label)}:</dt>
                    <dd className='min-w-0 break-all'>
                      {details?.[field.key]}
                    </dd>
                  </div>
                ))}
              </dl>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}
