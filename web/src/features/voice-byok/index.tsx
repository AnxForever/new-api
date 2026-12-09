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
import { Link } from '@tanstack/react-router'
import {
  KeyRound,
  Loader2,
  Mic,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from '@/components/ai-elements/conversation'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { getUserVoices, synthesizeSpeech } from '@/features/playground/api'
import { OFFICIAL_VOICE_GROUP } from '@/features/playground/lib/voice/voice-model-options'
import { cn } from '@/lib/utils'

import {
  type BYOKVoice,
  getBYOKAccount,
  listBYOKVoices,
  synthesizeBYOK,
  synthesizeBYOKDialogue,
} from './api'
import { DialoguePanel } from './dialogue-panel'
import {
  MAX_DIALOGUE_CHARS,
  MAX_DIALOGUE_TURNS,
  MAX_DIALOGUE_VOICES,
  dialogueStats,
} from './dialogue-script'
import { RealtimeTranscribePanel } from './realtime-panel'
import {
  listRelayVoices,
  synthesizeRelay,
  synthesizeRelayDialogue,
} from './relay-api'
import { ResultCard, type VoiceResult } from './result-card'
import { ScriptEditor } from './script-editor'

const STORAGE_KEY = 'newapi:elevenlabs:byok-key'
const RELAY_STORAGE_KEY = 'newapi:elevenlabs:relay-key'
const MAX_CHARS = 5000
const DIALOGUE_MODEL = 'eleven_v3'

type WorkbenchSource = 'byok' | 'site' | 'relay'

const MODELS: Array<{ value: string; label: string }> = [
  { value: 'eleven_multilingual_v2', label: 'Eleven Multilingual v2' },
  { value: 'eleven_turbo_v2_5', label: 'Eleven Turbo v2.5' },
  { value: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5' },
  { value: 'eleven_v3', label: 'Eleven v3' },
]

function readStoredKey(storageKey: string): string {
  try {
    return window.localStorage.getItem(storageKey) ?? ''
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

function VoiceSelect({
  voices,
  value,
  onChange,
  disabled,
  className,
}: {
  voices: BYOKVoice[]
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  className?: string
}) {
  const { t } = useTranslation()
  return (
    <Select
      items={voices.map((voice) => ({
        value: voice.voice_id,
        label: voice.name,
      }))}
      value={value}
      onValueChange={(next) => next && onChange(next)}
      disabled={disabled}
    >
      <SelectTrigger className={cn('h-8', className)} aria-label={t('Voice')}>
        <SelectValue placeholder={t('Choose a voice')} />
      </SelectTrigger>
      <SelectContent>
        {voices.map((voice) => (
          <SelectItem key={voice.voice_id} value={voice.voice_id}>
            {voice.name}
            {voiceMeta(voice) ? ` · ${voiceMeta(voice)}` : ''}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function ModelSelect({
  value,
  onChange,
  disabled,
  className,
}: {
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  className?: string
}) {
  const { t } = useTranslation()
  return (
    <Select
      items={MODELS}
      value={value}
      onValueChange={(next) => next && onChange(next)}
      disabled={disabled}
    >
      <SelectTrigger className={cn('h-8', className)} aria-label={t('Model')}>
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
  )
}

/**
 * A ChatGPT-style workspace: finished generations scroll above, and the
 * composer stays docked at the bottom. The key lives only in this browser and
 * is forwarded once per request; nothing is stored or billed by the site.
 */
export function VoiceBYOK() {
  const { t } = useTranslation()
  const [key, setKey] = useState(() => readStoredKey(STORAGE_KEY))
  const [relayKey, setRelayKey] = useState(() =>
    readStoredKey(RELAY_STORAGE_KEY)
  )
  const [source, setSource] = useState<WorkbenchSource>('byok')
  const [mode, setMode] = useState<'single' | 'dialogue' | 'transcribe'>(
    'single'
  )
  const [draft, setDraft] = useState(() => readStoredKey(STORAGE_KEY))
  const [relayDraft, setRelayDraft] = useState(() =>
    readStoredKey(RELAY_STORAGE_KEY)
  )
  const [remember, setRemember] = useState(
    () => readStoredKey(STORAGE_KEY) !== ''
  )
  const [relayRemember, setRelayRemember] = useState(
    () => readStoredKey(RELAY_STORAGE_KEY) !== ''
  )
  const [keyExpanded, setKeyExpanded] = useState(false)
  const [keyVersion, setKeyVersion] = useState(0)
  const [relayVersion, setRelayVersion] = useState(0)
  const [connecting, setConnecting] = useState(false)
  const [connectError, setConnectError] = useState('')
  const [voiceId, setVoiceId] = useState('')
  const [modelId, setModelId] = useState(MODELS[0].value)
  const [text, setText] = useState('')
  const [dialogueScript, setDialogueScript] = useState('')
  const [dialogueVoiceMap, setDialogueVoiceMap] = useState<
    Record<string, string>
  >({})
  const [stability, setStability] = useState(0.5)
  const [similarity, setSimilarity] = useState(0.75)
  const [speed, setSpeed] = useState(1)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [results, setResults] = useState<VoiceResult[]>([])
  const [clearHistoryOpen, setClearHistoryOpen] = useState(false)
  const audioUrlsRef = useRef<string[]>([])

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
  const siteVoices = useQuery({
    queryKey: ['workbench-site-voices'],
    queryFn: () => getUserVoices('eleven-v4', OFFICIAL_VOICE_GROUP),
    enabled: source === 'site',
    retry: false,
    staleTime: 60_000,
  })
  const relayVoices = useQuery({
    queryKey: ['workbench-relay-voices', relayVersion],
    queryFn: () => listRelayVoices(relayKey),
    enabled: source === 'relay' && relayKey.length > 0,
    retry: false,
    staleTime: 5 * 60_000,
  })
  const activeKey = source === 'relay' ? relayKey : key
  const activeDraft = source === 'relay' ? relayDraft : draft
  const activeRemember = source === 'relay' ? relayRemember : remember
  const activeVoices = source === 'relay' ? relayVoices : voices
  const byokVoiceList = useMemo(
    () => (key ? (voices.data ?? []) : []),
    [key, voices.data]
  )
  const relayVoiceList = useMemo(
    () => (relayKey ? (relayVoices.data ?? []) : []),
    [relayKey, relayVoices.data]
  )
  const voiceList = useMemo<BYOKVoice[]>(() => {
    if (source === 'byok') return byokVoiceList
    if (source === 'relay') return relayVoiceList
    return (siteVoices.data?.voices ?? []).map((voice) => ({
      voice_id: voice.voice_id,
      name: voice.name,
      labels: voice.labels,
      category: voice.source,
    }))
  }, [byokVoiceList, relayVoiceList, siteVoices.data, source])

  const effectiveVoiceId = voiceList.some((voice) => voice.voice_id === voiceId)
    ? voiceId
    : (voiceList[0]?.voice_id ?? '')

  const dialogue = useMemo(
    () => dialogueStats(dialogueScript),
    [dialogueScript]
  )

  const effectiveDialogueVoiceMap = useMemo(() => {
    const next = { ...dialogueVoiceMap }
    for (const speaker of dialogue.speakers) {
      const picked = next[speaker]
      if (!picked || !voiceList.some((voice) => voice.voice_id === picked)) {
        next[speaker] = voiceList[0]?.voice_id ?? ''
      }
    }
    return next
  }, [dialogue.speakers, dialogueVoiceMap, voiceList])

  useEffect(
    () => () => {
      for (const url of audioUrlsRef.current) URL.revokeObjectURL(url)
      audioUrlsRef.current = []
    },
    []
  )

  const changeSource = (next: WorkbenchSource) => {
    setSource(next)
    setVoiceId('')
    setDialogueVoiceMap({})
    setKeyExpanded(false)
    setConnectError('')
    if (next !== 'byok') setMode('single')
  }

  const connect = async () => {
    const next = activeDraft.trim()
    if (!next) {
      toast.error(
        t(
          source === 'relay'
            ? 'Paste your New API key first.'
            : 'Paste your ElevenLabs API key first.'
        )
      )
      return
    }
    setConnecting(true)
    setConnectError('')
    try {
      if (source === 'relay') {
        await listRelayVoices(next)
        setRelayKey(next)
        setRelayVersion((value) => value + 1)
        try {
          if (activeRemember) {
            window.localStorage.setItem(RELAY_STORAGE_KEY, next)
          } else {
            window.localStorage.removeItem(RELAY_STORAGE_KEY)
          }
        } catch {
          // Private mode only costs the next visit some typing.
        }
      } else {
        await getBYOKAccount(next)
        setKey(next)
        setKeyVersion((value) => value + 1)
        try {
          if (activeRemember) window.localStorage.setItem(STORAGE_KEY, next)
          else window.localStorage.removeItem(STORAGE_KEY)
        } catch {
          // Private mode only costs the next visit some typing.
        }
      }
      setKeyExpanded(false)
      toast.success(t('Key connected'))
    } catch (error) {
      const message = (error as Error).message
      setConnectError(message)
      toast.error(message)
    } finally {
      setConnecting(false)
    }
  }

  const disconnect = () => {
    setKeyExpanded(false)
    setConnectError('')
    if (source === 'relay') {
      setRelayKey('')
      setRelayDraft('')
      setRelayVersion((value) => value + 1)
      try {
        window.localStorage.removeItem(RELAY_STORAGE_KEY)
      } catch {
        // Ignore storage failures; the in-memory key is already cleared.
      }
      return
    }
    setKey('')
    setDraft('')
    setKeyVersion((value) => value + 1)
    try {
      window.localStorage.removeItem(STORAGE_KEY)
    } catch {
      // Ignore storage failures; the in-memory key is already cleared.
    }
  }

  const addResult = (result: Omit<VoiceResult, 'id'>) => {
    audioUrlsRef.current.push(result.audioUrl)
    setResults((current) => [
      ...current,
      { ...result, id: `${Date.now()}-${current.length}` },
    ])
  }

  const textChars = useMemo(() => [...text].length, [text])
  const singleOverLimit = textChars > MAX_CHARS
  const singleLimitMessage = singleOverLimit
    ? t('Single line is limited to {{max}} characters.', { max: MAX_CHARS })
    : ''
  const dialogueMissingVoice = dialogue.speakers.some(
    (speaker) =>
      !voiceList.some(
        (voice) => voice.voice_id === effectiveDialogueVoiceMap[speaker]
      )
  )

  let dialogueLimitMessage = ''
  if (dialogue.overLimit === 'chars') {
    dialogueLimitMessage = t('Dialogue is limited to {{max}} characters.', {
      max: MAX_DIALOGUE_CHARS,
    })
  } else if (dialogue.overLimit === 'turns') {
    dialogueLimitMessage = t('Dialogue is limited to {{max}} turns.', {
      max: MAX_DIALOGUE_TURNS,
    })
  } else if (dialogue.overLimit === 'voices') {
    dialogueLimitMessage = t('Dialogue is limited to {{max}} voices.', {
      max: MAX_DIALOGUE_VOICES,
    })
  }

  const canGenerateSingle =
    !busy &&
    (source === 'site' || Boolean(activeKey)) &&
    effectiveVoiceId &&
    text.trim() &&
    !singleOverLimit
  const canGenerateDialogue =
    source !== 'site' &&
    !busy &&
    activeKey &&
    dialogue.lines.length > 0 &&
    !dialogueMissingVoice &&
    !dialogue.overLimit

  const generateSingle = async () => {
    if (source !== 'site' && !activeKey) {
      toast.error(
        t(
          source === 'relay'
            ? 'Connect your New API key first.'
            : 'Connect your ElevenLabs key first.'
        )
      )
      return
    }
    if (!effectiveVoiceId) {
      toast.error(t('Choose a voice first.'))
      return
    }
    if (!text.trim()) {
      toast.error(t('Enter the text first.'))
      return
    }
    if (singleOverLimit) {
      toast.error(singleLimitMessage)
      return
    }
    setBusy(true)
    try {
      let blob: Blob
      if (source === 'site') {
        blob = await synthesizeSpeech(
          'eleven-v4',
          text.trim(),
          effectiveVoiceId,
          { speed },
          undefined,
          undefined,
          OFFICIAL_VOICE_GROUP
        )
      } else if (source === 'relay') {
        blob = await synthesizeRelay(relayKey, {
          voiceId: effectiveVoiceId,
          text: text.trim(),
          modelId,
          voiceSettings: {
            stability,
            similarity_boost: similarity,
            speed,
            use_speaker_boost: true,
          },
        })
      } else {
        blob = await synthesizeBYOK(key, {
          voiceId: effectiveVoiceId,
          text: text.trim(),
          modelId,
          voiceSettings: {
            stability,
            similarity_boost: similarity,
            speed,
            use_speaker_boost: true,
          },
        })
      }
      let modelLabel =
        MODELS.find((model) => model.value === modelId)?.label ?? modelId
      if (source === 'site') modelLabel = t('Site voices')
      else if (source === 'relay') modelLabel = t('11labs channel')
      const voiceName =
        voiceList.find((voice) => voice.voice_id === effectiveVoiceId)?.name ??
        effectiveVoiceId
      addResult({
        mode: 'single',
        text: text.trim(),
        meta: `${modelLabel} · ${voiceName}`,
        audioUrl: URL.createObjectURL(blob),
        downloadName: 'byok-speech.mp3',
      })
      toast.success(t('Speech generated'))
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const generateDialogue = async () => {
    if (source === 'site' || !activeKey) {
      toast.error(
        t(
          source === 'relay'
            ? 'Connect your New API key first.'
            : 'Connect your ElevenLabs key first.'
        )
      )
      return
    }
    if (dialogue.lines.length === 0) {
      toast.error(t('Write at least one line first.'))
      return
    }
    const missing = dialogue.speakers.find(
      (speaker) => !effectiveDialogueVoiceMap[speaker]
    )
    if (missing) {
      toast.error(t('Choose a voice for {{name}}.', { name: missing }))
      return
    }
    if (dialogueLimitMessage) {
      toast.error(dialogueLimitMessage)
      return
    }
    setBusy(true)
    try {
      const turns = dialogue.lines.map((line) => ({
        text: line.text,
        voiceId: effectiveDialogueVoiceMap[line.speaker],
      }))
      const blob =
        source === 'relay'
          ? await synthesizeRelayDialogue(relayKey, {
              modelId: DIALOGUE_MODEL,
              turns,
            })
          : await synthesizeBYOKDialogue(key, {
              modelId: DIALOGUE_MODEL,
              turns,
            })
      addResult({
        mode: 'dialogue',
        text: dialogueScript.trim(),
        meta: t('{{speakers}} characters · {{turns}} turns', {
          speakers: dialogue.speakers.length,
          turns: dialogue.lines.length,
        }),
        audioUrl: URL.createObjectURL(blob),
        downloadName: 'byok-dialogue.mp3',
      })
      toast.success(t('Dialogue generated'))
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const usage = account.data
  const canGenerate =
    mode === 'single' ? canGenerateSingle : canGenerateDialogue

  let connectionLabel = t('Not connected')
  if (source === 'site') {
    connectionLabel = t('Site voices')
  } else if (source === 'relay') {
    connectionLabel = relayKey ? t('11labs channel') : t('Not connected')
  } else if (key) {
    connectionLabel = usage
      ? t('Connected · {{tier}}', { tier: usage.tier || '-' })
      : t('Key connected')
  }

  let emptyAction = null
  if (source === 'site') {
    emptyAction = (
      <Button size='sm' render={<Link to='/voice-studio/clone' />}>
        {t('Clone a voice')}
      </Button>
    )
  } else if (activeKey) {
    emptyAction = (
      <p className='text-muted-foreground text-xs'>
        {t(
          'Write or import the text below, then press Generate. Files stay on this device.'
        )}
      </p>
    )
  } else {
    emptyAction = (
      <Button size='sm' onClick={() => setKeyExpanded(true)}>
        <KeyRound aria-hidden='true' />
        {t('Connect your key')}
      </Button>
    )
  }

  let emptyTitle = t('Synthesize with your own ElevenLabs key')
  let emptyDescription = t(
    'Your key stays in this browser. The site forwards it once per generation and never stores or logs it; ElevenLabs bills your own account.'
  )
  if (source === 'site') {
    emptyTitle = t('Site voices')
    emptyDescription = t(
      'Choose a public voice or your own clone. Generation is billed by the site.'
    )
  } else if (source === 'relay') {
    emptyTitle = t('Use your 11labs channel')
    emptyDescription = t(
      'This channel uses the site’s ElevenLabs account. Only users with an authorized New API key can generate.'
    )
  }

  return (
    <div className='voice-byok-page flex min-h-0 flex-1 flex-col'>
      <header className='bg-background/95 z-10 shrink-0 border-b px-3 py-2 supports-backdrop-filter:backdrop-blur sm:px-4'>
        <div className='mx-auto flex w-full max-w-3xl flex-wrap items-center gap-x-2 gap-y-1'>
          <Mic aria-hidden='true' className='size-4' />
          <h1 className='text-sm font-semibold'>{t('Voice Workbench')}</h1>
          <span className='text-muted-foreground text-xs'>
            {connectionLabel}
          </span>
          {source === 'byok' && usage ? (
            <span className='text-muted-foreground hidden text-xs sm:inline'>
              {t('{{used}} / {{limit}} characters used', {
                used: usage.character_count,
                limit: usage.character_limit,
              })}
            </span>
          ) : null}
          <div className='ms-auto flex flex-wrap items-center gap-1.5'>
            {results.length > 0 ? (
              <Button
                size='sm'
                variant='ghost'
                onClick={() => setClearHistoryOpen(true)}
              >
                {t('Clear history')}
              </Button>
            ) : null}
            <Button
              size='sm'
              variant={source === 'site' ? 'default' : 'ghost'}
              onClick={() => changeSource('site')}
            >
              {t('Site voices')}
            </Button>
            <Button
              size='sm'
              variant={source === 'relay' ? 'default' : 'ghost'}
              onClick={() => changeSource('relay')}
            >
              {t('11labs channel')}
            </Button>
            <Button
              size='sm'
              variant={source === 'byok' ? 'default' : 'ghost'}
              onClick={() => changeSource('byok')}
            >
              {t('ElevenLabs key')}
            </Button>
            {source === 'site' ? (
              <Button
                size='sm'
                variant='outline'
                render={<Link to='/voice-studio/clone' />}
              >
                {t('Clone a voice')}
              </Button>
            ) : (
              <Button
                size='sm'
                variant='outline'
                onClick={() => setKeyExpanded((current) => !current)}
              >
                <KeyRound aria-hidden='true' />
                {activeKey ? t('Change key') : t('Connect')}
              </Button>
            )}
          </div>
        </div>
      </header>

      <Conversation className='flex-1'>
        <ConversationContent className='mx-auto w-full max-w-3xl space-y-3 p-3 sm:p-4'>
          {source !== 'site' && keyExpanded ? (
            <div className='bg-card rounded-xl border p-3'>
              <div className='flex flex-wrap items-center gap-2'>
                <KeyRound aria-hidden='true' className='size-4' />
                <span className='text-sm font-medium'>
                  {t(
                    source === 'relay'
                      ? 'Step 1 · Connect your New API key'
                      : 'Step 1 · Connect your ElevenLabs key'
                  )}
                </span>
                {activeVoices.isLoading ? (
                  <Loader2 aria-hidden='true' className='size-4 animate-spin' />
                ) : null}
                {activeKey ? (
                  <Button
                    className='ms-auto'
                    size='sm'
                    variant='ghost'
                    onClick={() => setKeyExpanded(false)}
                  >
                    {t('Cancel')}
                  </Button>
                ) : null}
              </div>
              <p className='text-muted-foreground mt-1 text-xs'>
                {t(
                  source === 'relay'
                    ? 'Paste the New API key we gave you. Only approved users have one.'
                    : 'Copy a key from ElevenLabs → Settings → API Keys and paste it here.'
                )}
              </p>
              {source === 'byok' ? (
                <p className='text-muted-foreground mt-1 text-xs'>
                  {t(
                    'A shared key can only use the voices already saved in that account. To use other voices, ask the key owner to add them in ElevenLabs first, then connect the key again here.'
                  )}
                </p>
              ) : null}
              <div className='mt-2 flex flex-wrap items-center gap-2'>
                <Input
                  autoComplete='off'
                  className='min-w-0 flex-1 font-mono'
                  placeholder={source === 'relay' ? t('New API key') : 'sk_...'}
                  type='password'
                  value={activeDraft}
                  onChange={(event) => {
                    if (source === 'relay') setRelayDraft(event.target.value)
                    else setDraft(event.target.value)
                  }}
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
                {activeKey ? (
                  <Button variant='outline' onClick={disconnect}>
                    {t('Disconnect')}
                  </Button>
                ) : null}
              </div>
              <label className='mt-2 flex items-center gap-2 text-sm'>
                <input
                  checked={activeRemember}
                  type='checkbox'
                  onChange={(event) => {
                    if (source === 'relay') {
                      setRelayRemember(event.target.checked)
                    } else {
                      setRemember(event.target.checked)
                    }
                  }}
                />
                {t('Remember on this device')}
              </label>
              {connectError || activeVoices.error ? (
                <p className='text-destructive mt-2 text-sm'>
                  {connectError || (activeVoices.error as Error).message}
                </p>
              ) : null}
              {source === 'byok' ? (
                <p className='text-muted-foreground mt-2 text-xs'>
                  {t(
                    'If your key has an IP allowlist, add this site server’s address first.'
                  )}
                </p>
              ) : null}
            </div>
          ) : null}

          {results.length === 0 ? (
            <div className='flex min-h-[26dvh] flex-col items-center justify-center gap-2 p-3 text-center sm:min-h-[36dvh] sm:gap-3 sm:p-4'>
              <div className='bg-muted text-muted-foreground hidden rounded-full p-3 sm:block'>
                <Mic aria-hidden='true' className='size-6' />
              </div>
              <div className='space-y-1'>
                <h2 className='text-base font-semibold'>{emptyTitle}</h2>
                <p className='text-muted-foreground mx-auto max-w-md text-xs sm:text-sm'>
                  {emptyDescription}
                </p>
              </div>
              {emptyAction}
            </div>
          ) : (
            results.map((result, index) => (
              <ResultCard
                key={result.id}
                result={result}
                autoPlay={index === results.length - 1}
              />
            ))
          )}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>

      <div className='bg-background shrink-0 border-t'>
        <div className='mx-auto w-full max-w-3xl space-y-2 px-3 pt-2 pb-2 sm:px-4'>
          {source !== 'site' && mode === 'dialogue' ? (
            <DialoguePanel
              script={dialogueScript}
              apiKey={activeKey}
              voices={voiceList}
              voiceMap={effectiveDialogueVoiceMap}
              onVoiceChange={(speaker, nextVoice) =>
                setDialogueVoiceMap((current) => ({
                  ...current,
                  [speaker]: nextVoice,
                }))
              }
              busy={busy}
              source={source === 'relay' ? 'relay' : 'byok'}
            />
          ) : null}

          {mode === 'dialogue' &&
          dialogueScript.trim() &&
          dialogue.lines.length === 0 ? (
            <p className='text-destructive text-xs'>
              {t(
                'No line was recognized. Start each line with “Name:” so the text can be read.'
              )}
            </p>
          ) : null}

          {source !== 'site' &&
          activeKey &&
          !activeVoices.isLoading &&
          voiceList.length === 0 ? (
            <p className='text-destructive text-xs'>
              {t('No voices were found on this account.')}{' '}
              {source === 'byok'
                ? t(
                    'A shared key can only use the voices already saved in that account. To use other voices, ask the key owner to add them in ElevenLabs first, then connect the key again here.'
                  )
                : null}
            </p>
          ) : null}
          {source !== 'site' && activeVoices.error ? (
            <p className='text-destructive text-xs'>
              {(activeVoices.error as Error).message}
            </p>
          ) : null}
          {source === 'site' && siteVoices.error ? (
            <p className='text-destructive text-xs'>
              {(siteVoices.error as Error).message}
            </p>
          ) : null}

          <div className='bg-muted mx-auto flex w-fit rounded-lg p-0.5'>
            <Button
              size='xs'
              variant={mode === 'single' ? 'default' : 'ghost'}
              onClick={() => setMode('single')}
            >
              {t('Single line')}
            </Button>
            <Button
              size='xs'
              variant={mode === 'dialogue' ? 'default' : 'ghost'}
              disabled={source === 'site'}
              onClick={() => setMode('dialogue')}
            >
              {t('Multi-speaker dialogue')}
            </Button>
            <Button
              size='xs'
              variant={mode === 'transcribe' ? 'default' : 'ghost'}
              disabled={source !== 'byok'}
              onClick={() => setMode('transcribe')}
            >
              {t('Live transcription')}
            </Button>
          </div>

          {source === 'byok' && mode === 'transcribe' ? (
            <RealtimeTranscribePanel apiKey={key} />
          ) : (
            <ScriptEditor
              inputId={
                mode === 'single' ? 'voice-byok-single' : 'voice-byok-dialogue'
              }
              value={mode === 'single' ? text : dialogueScript}
              onChange={mode === 'single' ? setText : setDialogueScript}
              ariaLabel={
                mode === 'single'
                  ? t('Text to read aloud')
                  : t('Multi-speaker dialogue')
              }
              placeholder={
                mode === 'single'
                  ? t('Type or paste the text to read aloud…')
                  : 'Alice: 你好，最近怎么样？\nBob: 挺好的，谢谢关心。'
              }
              count={mode === 'single' ? textChars : dialogue.totalChars}
              maxCount={mode === 'single' ? MAX_CHARS : MAX_DIALOGUE_CHARS}
              overLimitMessage={
                mode === 'single' ? singleLimitMessage : dialogueLimitMessage
              }
              onSubmitShortcut={() => {
                if (!canGenerate) return
                if (mode === 'single') void generateSingle()
                else void generateDialogue()
              }}
              toolbar={
                mode === 'single' ? (
                  <>
                    <VoiceSelect
                      voices={voiceList}
                      value={effectiveVoiceId}
                      onChange={setVoiceId}
                      disabled={
                        source === 'site'
                          ? siteVoices.isLoading || voiceList.length === 0
                          : !activeKey ||
                            activeVoices.isLoading ||
                            voiceList.length === 0
                      }
                      className='min-w-0 flex-1 sm:w-36 sm:flex-none'
                    />
                    {source !== 'site' ? (
                      <span className='hidden sm:contents'>
                        <ModelSelect
                          value={modelId}
                          onChange={setModelId}
                          disabled={!activeKey}
                          className='sm:w-40'
                        />
                      </span>
                    ) : null}
                    <Button
                      size='sm'
                      variant='ghost'
                      aria-label={t('Voice settings')}
                      onClick={() => setSettingsOpen(true)}
                    >
                      <SlidersHorizontal aria-hidden='true' />
                      <span className='hidden sm:inline'>
                        {t('Voice settings')}
                      </span>
                    </Button>
                  </>
                ) : null
              }
              actions={
                <Button
                  disabled={!canGenerate}
                  onClick={() => {
                    if (!canGenerate) return
                    if (mode === 'single') void generateSingle()
                    else void generateDialogue()
                  }}
                >
                  {busy ? <Loader2 className='size-4 animate-spin' /> : null}
                  {mode === 'single'
                    ? t('Generate speech')
                    : t('Generate dialogue')}
                </Button>
              }
            />
          )}

          {source !== 'site' ? (
            <p className='text-muted-foreground flex items-center justify-center gap-1 text-[11px]'>
              <ShieldCheck aria-hidden='true' className='size-3.5' />
              {t(
                'The key is kept unencrypted in this browser. Only use it on a device you trust.'
              )}
            </p>
          ) : null}
        </div>
      </div>

      <Dialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        title={t('Voice settings')}
        footer={
          <div className='flex justify-end'>
            <Button onClick={() => setSettingsOpen(false)}>{t('Close')}</Button>
          </div>
        }
      >
        <div className='mb-3 grid gap-3 sm:grid-cols-2'>
          <div className='space-y-1 text-sm'>
            <span>{t('Voice')}</span>
            <VoiceSelect
              voices={voiceList}
              value={effectiveVoiceId}
              onChange={setVoiceId}
              disabled={
                source === 'site'
                  ? siteVoices.isLoading || voiceList.length === 0
                  : !activeKey ||
                    activeVoices.isLoading ||
                    voiceList.length === 0
              }
              className='w-full'
            />
          </div>
          {source !== 'site' ? (
            <div className='space-y-1 text-sm'>
              <span>{t('Model')}</span>
              <ModelSelect
                value={modelId}
                onChange={setModelId}
                disabled={!activeKey}
                className='w-full'
              />
            </div>
          ) : null}
        </div>
        <div className='grid gap-3 sm:grid-cols-3'>
          {source !== 'site' ? (
            <>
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
                  onChange={(event) => setStability(Number(event.target.value))}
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
            </>
          ) : null}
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
              onChange={(event) => setSpeed(Number(event.target.value))}
            />
          </label>
        </div>
      </Dialog>

      <ConfirmDialog
        open={clearHistoryOpen}
        onOpenChange={setClearHistoryOpen}
        title={t('Clear the history?')}
        desc={t('The audio files in this session will be removed.')}
        confirmText={t('Clear')}
        destructive
        handleConfirm={() => {
          for (const url of audioUrlsRef.current) URL.revokeObjectURL(url)
          audioUrlsRef.current = []
          setResults([])
          setClearHistoryOpen(false)
        }}
      />
    </div>
  )
}
