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
import { useQuery } from '@tanstack/react-query'
import { Download, KeyRound, Loader2, ShieldCheck } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

import {
  type BYOKVoice,
  getBYOKAccount,
  listBYOKVoices,
  synthesizeBYOK,
} from './api'
import { BYOKDialogue } from './dialogue-panel'
import { ScriptEditor } from './script-editor'

const STORAGE_KEY = 'newapi:elevenlabs:byok-key'
const MAX_CHARS = 5000

const MODELS: Array<{ value: string; label: string }> = [
  { value: 'eleven_multilingual_v2', label: 'Eleven Multilingual v2' },
  { value: 'eleven_turbo_v2_5', label: 'Eleven Turbo v2.5' },
  { value: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5' },
  { value: 'eleven_v3', label: 'Eleven v3' },
]

function readStoredKey(): string {
  try {
    return window.localStorage.getItem(STORAGE_KEY) ?? ''
  } catch {
    return ''
  }
}

function voiceMeta(voice: BYOKVoice): string {
  const labels = voice.labels ?? {}
  const parts: string[] = []
  for (const name of ['gender', 'accent', 'age']) {
    const value = labels[name]
    if (typeof value === 'string' && value.trim()) parts.push(value.trim())
  }
  if (voice.category) parts.unshift(voice.category)
  return parts.join(' · ')
}

/**
 * Bring-your-own-key speech. The key never leaves the browser except as a
 * per-request header to this site, which forwards it to ElevenLabs and keeps
 * nothing. Nothing here touches site credits.
 */
export function VoiceBYOK() {
  const { t } = useTranslation()
  const [key, setKey] = useState(readStoredKey)
  const [mode, setMode] = useState<'single' | 'dialogue'>('single')
  const [draft, setDraft] = useState(() => readStoredKey())
  const [remember, setRemember] = useState(() => readStoredKey() !== '')
  const [editingKey, setEditingKey] = useState(false)
  const [keyVersion, setKeyVersion] = useState(0)
  const [connecting, setConnecting] = useState(false)
  const [voiceId, setVoiceId] = useState('')
  const [modelId, setModelId] = useState(MODELS[0].value)
  const [text, setText] = useState('')
  const [dialogueScript, setDialogueScript] = useState('')
  const [stability, setStability] = useState(0.5)
  const [similarity, setSimilarity] = useState(0.75)
  const [speed, setSpeed] = useState(1)
  const [busy, setBusy] = useState(false)
  const [audioUrl, setAudioUrl] = useState<string | null>(null)
  const audioRef = useRef<string | null>(null)

  const account = useQuery({
    queryKey: ['byok-account', keyVersion],
    queryFn: () => getBYOKAccount(key),
    enabled: key.length > 0,
    retry: false,
    staleTime: 60_000,
  })
  const voices = useQuery({
    queryKey: ['byok-voices', keyVersion],
    queryFn: () => listBYOKVoices(key),
    enabled: key.length > 0,
    retry: false,
    staleTime: 5 * 60_000,
  })
  const voiceList = useMemo(
    () => (key ? (voices.data ?? []) : []),
    [key, voices.data]
  )

  useEffect(() => {
    if (voiceList.length === 0) return
    if (voiceList.some((voice) => voice.voice_id === voiceId)) return
    setVoiceId(voiceList[0].voice_id)
  }, [voiceId, voiceList])

  useEffect(
    () => () => {
      if (audioRef.current) URL.revokeObjectURL(audioRef.current)
    },
    []
  )

  const connect = async () => {
    const next = draft.trim()
    if (!next) {
      toast.error(t('Paste your ElevenLabs API key first.'))
      return
    }
    setConnecting(true)
    try {
      await getBYOKAccount(next)
      setKey(next)
      setKeyVersion((value) => value + 1)
      setEditingKey(false)
      try {
        if (remember) window.localStorage.setItem(STORAGE_KEY, next)
        else window.localStorage.removeItem(STORAGE_KEY)
      } catch {
        // Private mode only costs the next visit some typing.
      }
      toast.success(t('Key connected'))
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setConnecting(false)
    }
  }

  const disconnect = () => {
    setKey('')
    setDraft('')
    setKeyVersion((value) => value + 1)
    setEditingKey(false)
    try {
      window.localStorage.removeItem(STORAGE_KEY)
    } catch {
      // Ignore storage failures; the in-memory key is already cleared.
    }
    if (audioRef.current) URL.revokeObjectURL(audioRef.current)
    audioRef.current = null
    setAudioUrl(null)
  }

  const textChars = useMemo(() => [...text].length, [text])
  const overSingleLimit = textChars > MAX_CHARS

  const generate = async () => {
    if (!key) {
      toast.error(t('Connect your ElevenLabs key first.'))
      return
    }
    if (!voiceId) {
      toast.error(t('Choose a voice first.'))
      return
    }
    if (!text.trim()) {
      toast.error(t('Enter the text first.'))
      return
    }
    if (overSingleLimit) {
      toast.error(
        t('Single line is limited to {{max}} characters.', { max: MAX_CHARS })
      )
      return
    }
    setBusy(true)
    try {
      const blob = await synthesizeBYOK(key, {
        voiceId,
        text: text.trim(),
        modelId,
        voiceSettings: {
          stability,
          similarity_boost: similarity,
          speed,
          use_speaker_boost: true,
        },
      })
      if (audioRef.current) URL.revokeObjectURL(audioRef.current)
      const url = URL.createObjectURL(blob)
      audioRef.current = url
      setAudioUrl(url)
      toast.success(t('Speech generated'))
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const usage = account.data
  const percent =
    usage && usage.character_limit > 0
      ? Math.min(100, (usage.character_count / usage.character_limit) * 100)
      : 0
  const keyExpanded = !key || editingKey

  return (
    <div className='voice-byok-page mx-auto w-full max-w-6xl space-y-4 p-4'>
      <div>
        <h1 className='text-xl font-semibold'>
          {t('Synthesize with your own ElevenLabs key')}
        </h1>
        <p className='text-muted-foreground text-sm'>
          {t(
            'Your key stays in this browser. The site forwards it once per generation and never stores or logs it; ElevenLabs bills your own account.'
          )}
        </p>
      </div>

      <Card>
        <CardContent className='space-y-3 pt-4'>
          <div className='flex flex-wrap items-center gap-x-2 gap-y-1'>
            <KeyRound aria-hidden='true' className='size-4 shrink-0' />
            {key && !editingKey ? (
              <>
                <span className='text-sm font-medium'>
                  {usage
                    ? t('Connected · {{tier}}', { tier: usage.tier || '-' })
                    : t('Key connected')}
                </span>
                {usage ? (
                  <span className='text-muted-foreground text-xs'>
                    {t('{{used}} / {{limit}} characters used', {
                      used: usage.character_count,
                      limit: usage.character_limit,
                    })}
                  </span>
                ) : null}
                <div className='ms-auto flex items-center gap-1.5'>
                  <Button
                    size='sm'
                    variant='ghost'
                    onClick={() => setEditingKey(true)}
                  >
                    {t('Change key')}
                  </Button>
                  <Button size='sm' variant='outline' onClick={disconnect}>
                    {t('Disconnect')}
                  </Button>
                </div>
              </>
            ) : (
              <span className='text-sm font-medium'>
                {t('Step 1 · Connect your ElevenLabs key')}
              </span>
            )}
            {key && account.isLoading ? (
              <Loader2 aria-hidden='true' className='size-4 animate-spin' />
            ) : null}
          </div>

          {key && !editingKey && usage ? (
            <div className='bg-muted h-1.5 overflow-hidden rounded-full'>
              <div
                className='bg-primary h-full rounded-full'
                style={{ width: `${percent}%` }}
              />
            </div>
          ) : null}

          {key && account.error ? (
            <p className='text-destructive text-sm'>
              {(account.error as Error).message}
            </p>
          ) : null}

          {keyExpanded ? (
            <div className='space-y-3'>
              <p className='text-muted-foreground text-xs'>
                {t(
                  'Copy a key from ElevenLabs → Settings → API Keys and paste it here.'
                )}
              </p>
              <div className='flex flex-wrap items-center gap-2'>
                <Input
                  autoComplete='off'
                  className='min-w-64 flex-1 font-mono'
                  placeholder='sk_...'
                  type='password'
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter') return
                    event.preventDefault()
                    void connect()
                  }}
                />
                <Button onClick={() => void connect()} disabled={connecting}>
                  {connecting ? (
                    <Loader2 className='size-4 animate-spin' />
                  ) : null}
                  {t('Connect')}
                </Button>
                {editingKey ? (
                  <Button variant='ghost' onClick={() => setEditingKey(false)}>
                    {t('Cancel')}
                  </Button>
                ) : null}
              </div>
              <label className='flex items-center gap-2 text-sm'>
                <input
                  checked={remember}
                  type='checkbox'
                  onChange={(event) => setRemember(event.target.checked)}
                />
                {t('Remember on this device')}
              </label>
              <p className='text-muted-foreground text-xs'>
                {t(
                  'If your key has an IP allowlist, add this site server’s address first.'
                )}
              </p>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardContent className='space-y-3 pt-4'>
          <div className='flex flex-wrap items-center gap-2'>
            <div className='flex gap-2'>
              <Button
                size='sm'
                variant={mode === 'single' ? 'default' : 'outline'}
                onClick={() => setMode('single')}
              >
                {t('Single line')}
              </Button>
              <Button
                size='sm'
                variant={mode === 'dialogue' ? 'default' : 'outline'}
                onClick={() => setMode('dialogue')}
              >
                {t('Multi-speaker dialogue')}
              </Button>
            </div>
            {mode === 'single' ? (
              <div className='flex w-full flex-wrap gap-2 sm:ms-auto sm:w-auto'>
                <Select
                  items={voiceList.map((voice) => ({
                    value: voice.voice_id,
                    label: voice.name,
                  }))}
                  value={voiceId}
                  onValueChange={(value) => value && setVoiceId(value)}
                  disabled={!key || voices.isLoading || voiceList.length === 0}
                >
                  <SelectTrigger
                    className='w-full sm:w-56'
                    aria-label={t('Voice')}
                  >
                    <SelectValue placeholder={t('Choose a voice')} />
                  </SelectTrigger>
                  <SelectContent>
                    {voiceList.map((voice) => (
                      <SelectItem key={voice.voice_id} value={voice.voice_id}>
                        {voice.name}
                        {voiceMeta(voice) ? ` · ${voiceMeta(voice)}` : ''}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select
                  items={MODELS}
                  value={modelId}
                  onValueChange={(value) => value && setModelId(value)}
                  disabled={!key}
                >
                  <SelectTrigger
                    className='w-full sm:w-48'
                    aria-label={t('Model')}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {MODELS.map((model) => (
                      <SelectItem key={model.value} value={model.value}>
                        {model.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}
          </div>

          {mode === 'single' &&
          key &&
          !voices.isLoading &&
          voiceList.length === 0 ? (
            <p className='text-muted-foreground text-sm'>
              {t('No voices were found on this account.')}
            </p>
          ) : null}
          {mode === 'single' && voices.error ? (
            <p className='text-destructive text-sm'>
              {(voices.error as Error).message}
            </p>
          ) : null}

          {mode === 'single' ? (
            <ScriptEditor
              inputId='voice-byok-single'
              value={text}
              onChange={setText}
              ariaLabel={t('Text to read aloud')}
              placeholder={t('Type or paste the text to read aloud…')}
              count={textChars}
              maxCount={MAX_CHARS}
              overLimitMessage={t(
                'Single line is limited to {{max}} characters.',
                { max: MAX_CHARS }
              )}
              footer={
                <div className='space-y-2'>
                  <Accordion className='w-full'>
                    <AccordionItem value='voice-settings'>
                      <AccordionTrigger className='hover:no-underline'>
                        {t('Voice settings')}
                      </AccordionTrigger>
                      <AccordionContent>
                        <div className='grid gap-3 sm:grid-cols-3'>
                          <label className='space-y-1 text-sm'>
                            <span>
                              {t('Stability')}: {stability.toFixed(2)}
                            </span>
                            <input
                              className='w-full'
                              max={1}
                              min={0}
                              step={0.05}
                              type='range'
                              value={stability}
                              onChange={(event) =>
                                setStability(Number(event.target.value))
                              }
                            />
                          </label>
                          <label className='space-y-1 text-sm'>
                            <span>
                              {t('Similarity')}: {similarity.toFixed(2)}
                            </span>
                            <input
                              className='w-full'
                              max={1}
                              min={0}
                              step={0.05}
                              type='range'
                              value={similarity}
                              onChange={(event) =>
                                setSimilarity(Number(event.target.value))
                              }
                            />
                          </label>
                          <label className='space-y-1 text-sm'>
                            <span>
                              {t('Speed')}: {speed.toFixed(2)}
                            </span>
                            <input
                              className='w-full'
                              max={1.2}
                              min={0.7}
                              step={0.05}
                              type='range'
                              value={speed}
                              onChange={(event) =>
                                setSpeed(Number(event.target.value))
                              }
                            />
                          </label>
                        </div>
                      </AccordionContent>
                    </AccordionItem>
                  </Accordion>
                  <Button
                    className='w-full sm:w-auto'
                    disabled={
                      busy ||
                      !key ||
                      !voiceId ||
                      !text.trim() ||
                      overSingleLimit
                    }
                    onClick={() => void generate()}
                  >
                    {busy ? <Loader2 className='size-4 animate-spin' /> : null}
                    {t('Generate speech')}
                  </Button>
                  {audioUrl ? (
                    <div className='space-y-1 rounded-md border p-2'>
                      <audio
                        autoPlay
                        controls
                        className='h-9 w-full'
                        src={audioUrl}
                      />
                      <a
                        className='text-primary inline-flex items-center gap-1 text-xs underline'
                        download='byok-speech.mp3'
                        href={audioUrl}
                      >
                        <Download className='size-3.5' />
                        {t('Download audio')}
                      </a>
                    </div>
                  ) : null}
                </div>
              }
            />
          ) : (
            <BYOKDialogue
              apiKey={key}
              voices={voiceList}
              script={dialogueScript}
              onScriptChange={setDialogueScript}
            />
          )}
        </CardContent>
      </Card>

      <p className='text-muted-foreground flex items-start gap-2 text-xs'>
        <ShieldCheck className='mt-0.5 size-4 shrink-0' />
        {t(
          'The key is kept unencrypted in this browser. Only use it on a device you trust.'
        )}
      </p>
    </div>
  )
}
