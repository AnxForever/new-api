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
import { ChevronDown, Loader2, Play, Users } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

import { type BYOKVoice, synthesizeBYOK } from './api'
import { type DialogueLine, dialogueStats } from './dialogue-script'
import { synthesizeRelay } from './relay-api'

const DIALOGUE_MODEL = 'eleven_v3'
const MAX_AUDITION_ROWS = 100

/**
 * Speaker voices and per-line audition for a dialogue. It sits above the
 * composer so the text stays the focus and the settings stay one click away.
 */
export function DialoguePanel({
  script,
  apiKey,
  voices,
  voiceMap,
  onVoiceChange,
  busy,
  source = 'byok',
}: {
  script: string
  apiKey: string
  voices: BYOKVoice[]
  voiceMap: Record<string, string>
  onVoiceChange: (speaker: string, voiceId: string) => void
  busy: boolean
  source?: 'byok' | 'relay'
}) {
  const { t } = useTranslation()
  const [previewing, setPreviewing] = useState<number | null>(null)
  const [preview, setPreview] = useState<{ seq: number; url: string } | null>(
    null
  )
  const cache = useRef(new Map<string, string>())
  const mountedRef = useRef(true)

  const stats = useMemo(() => dialogueStats(script), [script])

  useEffect(() => {
    const previews = cache.current
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      for (const url of previews.values()) URL.revokeObjectURL(url)
      previews.clear()
    }
  }, [])

  const previewLine = async (line: DialogueLine, index: number) => {
    const voiceId = voiceMap[line.speaker]
    if (!voiceId) {
      toast.error(t('Choose a voice for {{name}}.', { name: line.speaker }))
      return
    }
    const cacheKey = `${voiceId}|${line.text}`
    const cached = cache.current.get(cacheKey)
    if (cached) {
      setPreview((previous) => ({
        seq: (previous?.seq ?? 0) + 1,
        url: cached,
      }))
      return
    }
    setPreviewing(index)
    try {
      const input = {
        voiceId,
        text: line.text,
        modelId: DIALOGUE_MODEL,
      }
      const blob =
        source === 'relay'
          ? await synthesizeRelay(apiKey, input)
          : await synthesizeBYOK(apiKey, input)
      if (!mountedRef.current) return
      const url = URL.createObjectURL(blob)
      cache.current.set(cacheKey, url)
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

  if (stats.speakers.length === 0) return null

  return (
    <Collapsible className='bg-background rounded-xl border'>
      <CollapsibleTrigger className='hover:bg-muted/50 flex w-full flex-wrap items-center gap-2 rounded-xl px-3 py-2 text-left text-sm transition-colors'>
        <Users aria-hidden='true' className='size-4' />
        <span className='font-medium'>{t('Characters and audition')}</span>
        <span className='text-muted-foreground text-xs'>
          {t('{{speakers}} characters · {{lines}} lines', {
            speakers: stats.speakers.length,
            lines: stats.lines.length,
          })}
        </span>
        <ChevronDown
          aria-hidden='true'
          className='text-muted-foreground ms-auto size-4'
        />
      </CollapsibleTrigger>
      <CollapsibleContent className='space-y-3 border-t px-3 py-3'>
        <div className='grid gap-2 sm:grid-cols-2'>
          {stats.speakers.map((speaker) => (
            <label
              className='flex items-center gap-2 rounded-md border p-1.5'
              key={speaker}
            >
              <span className='w-16 shrink-0 truncate text-sm font-medium'>
                {speaker}
              </span>
              <Select
                items={voices.map((voice) => ({
                  value: voice.voice_id,
                  label: voice.name,
                }))}
                value={voiceMap[speaker] ?? ''}
                onValueChange={(value) => {
                  if (!value) return
                  onVoiceChange(speaker, value)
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
            </label>
          ))}
        </div>

        <div className='space-y-1'>
          <p className='text-sm font-medium'>{t('Audition line by line')}</p>
          <div className='max-h-48 divide-y overflow-y-auto rounded-md border'>
            {stats.lines.slice(0, MAX_AUDITION_ROWS).map((line, index) => (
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
          {stats.lines.length > MAX_AUDITION_ROWS ? (
            <p className='text-muted-foreground text-xs'>
              {t(
                'Only the first {{max}} lines can be auditioned here; generate to hear the whole scene.',
                { max: MAX_AUDITION_ROWS }
              )}
            </p>
          ) : null}
          <p className='text-muted-foreground text-xs'>
            {t('Each audition is billed as one speech request.')}
          </p>
        </div>

        {preview ? (
          <audio
            key={preview.seq}
            autoPlay
            controls
            className='h-9 w-full'
            src={preview.url}
          />
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  )
}
