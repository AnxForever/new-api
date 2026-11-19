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
import { Download, Loader2, Play } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

import { type BYOKVoice, synthesizeBYOK, synthesizeBYOKDialogue } from './api'
import { ScriptEditor } from './script-editor'

const MAX_DIALOGUE_CHARS = 2000
const MAX_DIALOGUE_TURNS = 64
const MAX_DIALOGUE_VOICES = 10
const MAX_AUDITION_ROWS = 100
const DIALOGUE_MODEL = 'eleven_v3'

interface DialogueLine {
  key: string
  speaker: string
  text: string
}

/**
 * Split the script into turns. A line without a `Name:` prefix continues the
 * previous speaker, matching the site's dialogue tools.
 */
function parseDialogueLines(script: string): DialogueLine[] {
  const lines: DialogueLine[] = []
  let active = ''
  const push = (speaker: string, text: string) => {
    const trimmed = text.trim()
    if (!trimmed) return
    lines.push({ key: `${lines.length}`, speaker, text: trimmed })
  }
  for (const raw of script.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const turn = line.match(/^([^:\r\n]{1,40})[:：]\s*(.*)$/)
    if (turn) {
      active = turn[1].trim()
      push(active, turn[2])
      continue
    }
    if (active) push(active, line)
  }
  return lines
}

/**
 * A whole scene in one request: every turn carries its speaker's voice, and
 * ElevenLabs renders the conversation in one audio file. Each line can also be
 * auditioned alone before spending the full request.
 */
export function BYOKDialogue({
  apiKey,
  voices,
  script: controlledScript,
  onScriptChange,
}: {
  apiKey: string
  voices: BYOKVoice[]
  /** When provided, the parent keeps the draft across mode switches. */
  script?: string
  onScriptChange?: (script: string) => void
}) {
  const { t } = useTranslation()
  const [localScript, setLocalScript] = useState('')
  const [voiceMap, setVoiceMap] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [audioUrl, setAudioUrl] = useState<string | null>(null)
  const [previewing, setPreviewing] = useState<number | null>(null)
  const [preview, setPreview] = useState<{
    seq: number
    url: string
  } | null>(null)
  const audioRef = useRef<string | null>(null)
  const previewCache = useRef(new Map<string, string>())
  const mountedRef = useRef(true)

  const script = controlledScript ?? localScript
  const setScript = (next: string) => {
    if (controlledScript === undefined) setLocalScript(next)
    onScriptChange?.(next)
  }

  const lines = useMemo(() => parseDialogueLines(script), [script])
  const speakers = useMemo(
    () => [...new Set(lines.map((line) => line.speaker))],
    [lines]
  )
  const totalChars = useMemo(
    () => lines.reduce((sum, line) => sum + [...line.text].length, 0),
    [lines]
  )
  const missingVoice = speakers.some(
    (speaker) => !voices.some((voice) => voice.voice_id === voiceMap[speaker])
  )

  let overLimitMessage = ''
  if (totalChars > MAX_DIALOGUE_CHARS) {
    overLimitMessage = t('Dialogue is limited to {{max}} characters.', {
      max: MAX_DIALOGUE_CHARS,
    })
  } else if (lines.length > MAX_DIALOGUE_TURNS) {
    overLimitMessage = t('Dialogue is limited to {{max}} turns.', {
      max: MAX_DIALOGUE_TURNS,
    })
  } else if (speakers.length > MAX_DIALOGUE_VOICES) {
    overLimitMessage = t('Dialogue is limited to {{max}} voices.', {
      max: MAX_DIALOGUE_VOICES,
    })
  }
  const overLimit = overLimitMessage !== ''

  useEffect(() => {
    if (voices.length === 0) return
    setVoiceMap((current) => {
      let changed = false
      const next = { ...current }
      for (const speaker of speakers) {
        const picked = next[speaker]
        if (!picked || !voices.some((voice) => voice.voice_id === picked)) {
          next[speaker] = voices[0].voice_id
          changed = true
        }
      }
      return changed ? next : current
    })
  }, [speakers, voices])

  useEffect(() => {
    const previewUrls = previewCache.current
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (audioRef.current) URL.revokeObjectURL(audioRef.current)
      for (const url of previewUrls.values()) URL.revokeObjectURL(url)
      previewUrls.clear()
    }
  }, [])

  const generate = async () => {
    if (!apiKey) {
      toast.error(t('Connect your ElevenLabs key first.'))
      return
    }
    if (lines.length === 0) {
      toast.error(t('Write at least one line first.'))
      return
    }
    const missing = speakers.find((speaker) => !voiceMap[speaker])
    if (missing) {
      toast.error(t('Choose a voice for {{name}}.', { name: missing }))
      return
    }
    if (overLimit) {
      toast.error(overLimitMessage)
      return
    }
    setBusy(true)
    try {
      const blob = await synthesizeBYOKDialogue(apiKey, {
        modelId: DIALOGUE_MODEL,
        turns: lines.map((line) => ({
          text: line.text,
          voiceId: voiceMap[line.speaker],
        })),
      })
      if (!mountedRef.current) return
      if (audioRef.current) URL.revokeObjectURL(audioRef.current)
      const url = URL.createObjectURL(blob)
      audioRef.current = url
      setAudioUrl(url)
      toast.success(t('Dialogue generated'))
    } catch (error) {
      if (mountedRef.current) toast.error((error as Error).message)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const previewLine = async (line: DialogueLine, index: number) => {
    const voiceId = voiceMap[line.speaker]
    if (!voiceId) {
      toast.error(t('Choose a voice for {{name}}.', { name: line.speaker }))
      return
    }
    const cacheKey = `${voiceId}|${line.text}`
    const cached = previewCache.current.get(cacheKey)
    if (cached) {
      setPreview((previous) => ({
        seq: (previous?.seq ?? 0) + 1,
        url: cached,
      }))
      return
    }
    setPreviewing(index)
    try {
      const blob = await synthesizeBYOK(apiKey, {
        voiceId,
        text: line.text,
        modelId: DIALOGUE_MODEL,
      })
      if (!mountedRef.current) return
      const url = URL.createObjectURL(blob)
      previewCache.current.set(cacheKey, url)
      setPreview((previous) => ({
        seq: (previous?.seq ?? 0) + 1,
        url,
      }))
    } catch (error) {
      if (mountedRef.current) toast.error((error as Error).message)
    } finally {
      if (mountedRef.current) setPreviewing(null)
    }
  }

  return (
    <div className='space-y-3'>
      <ScriptEditor
        inputId='voice-byok-dialogue'
        value={script}
        onChange={setScript}
        ariaLabel={t('Multi-speaker dialogue')}
        placeholder={'Alice: 你好，最近怎么样？\nBob: 挺好的，谢谢关心。'}
        count={totalChars}
        maxCount={MAX_DIALOGUE_CHARS}
        overLimitMessage={overLimitMessage}
        footer={
          <div className='space-y-2'>
            <Button
              className='w-full sm:w-auto'
              disabled={
                busy ||
                previewing !== null ||
                !apiKey ||
                missingVoice ||
                lines.length === 0 ||
                overLimit
              }
              onClick={() => void generate()}
            >
              {busy ? <Loader2 className='size-4 animate-spin' /> : null}
              {t('Generate dialogue')}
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
                  download='byok-dialogue.mp3'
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

      <p className='text-muted-foreground text-xs'>
        {t(
          'Write one “Name: line” per turn. Each speaker can use a different voice from your account; the scene renders as one audio file.'
        )}
      </p>

      {script.trim() && lines.length === 0 ? (
        <p className='text-destructive text-sm'>
          {t(
            'No line was recognized. Start each line with “Name:” so the text can be read.'
          )}
        </p>
      ) : null}

      {speakers.map((speaker) => (
        <div
          className='grid items-center gap-2 rounded-md border p-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]'
          key={speaker}
        >
          <span className='truncate text-sm font-medium'>{speaker}</span>
          <Select
            items={voices.map((voice) => ({
              value: voice.voice_id,
              label: voice.name,
            }))}
            value={voiceMap[speaker] ?? ''}
            onValueChange={(value) => {
              if (!value) return
              setVoiceMap((current) => ({ ...current, [speaker]: value }))
            }}
            disabled={voices.length === 0}
          >
            <SelectTrigger
              className='w-full'
              aria-label={t('Voice for {{name}}', { name: speaker })}
            >
              <SelectValue placeholder={t('Choose a voice')} />
            </SelectTrigger>
            <SelectContent>
              {voices.map((voice) => (
                <SelectItem key={voice.voice_id} value={voice.voice_id}>
                  {voice.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ))}

      {lines.length > 0 ? (
        <div className='space-y-2'>
          <div className='flex flex-wrap items-center justify-between gap-2'>
            <p className='text-sm font-medium'>{t('Audition line by line')}</p>
            <span className='text-muted-foreground text-xs'>
              {t('Each audition is billed as one speech request.')}
            </span>
          </div>
          <div className='max-h-56 divide-y overflow-y-auto rounded-md border'>
            {lines.slice(0, MAX_AUDITION_ROWS).map((line, index) => (
              <div
                className='flex items-center gap-2 px-2 py-1.5 text-sm'
                key={line.key}
              >
                <span className='text-muted-foreground w-16 shrink-0 truncate'>
                  {line.speaker}
                </span>
                <span className='min-w-0 flex-1 truncate' title={line.text}>
                  {line.text}
                </span>
                <Button
                  size='sm'
                  variant='outline'
                  disabled={
                    busy ||
                    previewing !== null ||
                    !apiKey ||
                    !voices.some(
                      (voice) => voice.voice_id === voiceMap[line.speaker]
                    )
                  }
                  onClick={() => void previewLine(line, index)}
                >
                  {previewing === index ? (
                    <Loader2 className='size-3.5 animate-spin' />
                  ) : (
                    <Play className='size-3.5' />
                  )}
                  {t('Listen')}
                </Button>
              </div>
            ))}
          </div>
          {lines.length > MAX_AUDITION_ROWS ? (
            <p className='text-muted-foreground text-xs'>
              {t(
                'Only the first {{max}} lines can be auditioned here; generate to hear the whole scene.',
                { max: MAX_AUDITION_ROWS }
              )}
            </p>
          ) : null}
          {preview ? (
            <audio
              key={preview.seq}
              autoPlay
              controls
              className='h-9 w-full'
              src={preview.url}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
