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
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { Loader2, RefreshCw, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { VoiceLibraryDialog } from '@/features/playground/components/voice/voice-library-dialog'
import { useOfficialVoiceCapabilities } from '@/features/playground/hooks/use-official-voice-capabilities'
import { OFFICIAL_VOICE_GROUP } from '@/features/playground/lib/voice/voice-model-options'
import { RealtimeTranscribePanel } from '@/features/voice-byok/realtime-panel'
import { useStatus } from '@/hooks/use-status'
import { isSidebarModuleEnabledFromStatus } from '@/lib/nav-modules'
import { ROLE } from '@/lib/roles'
import { useAuthStore } from '@/stores/auth-store'

import {
  createDialogue,
  createTranscription,
  createVoiceChanger,
  deleteVoiceTask,
  getVoiceTask,
  getUserVoiceCapabilities,
  initDubbingUpload,
  listVoiceModels,
  listVoiceTasks,
  retryVoiceTask,
  uploadDubbingChunk,
  completeDubbingUpload,
  voiceTaskFileUrl,
} from './api'
import { LibraryPoolPanel } from './library-pool'
import { OfficialAccountsPanel } from './official-accounts'
import { OfficialClonesPanel } from './official-clones'
import {
  OfficialAudioIsolationPanel,
  OfficialForcedAlignmentPanel,
  OfficialMusicPanel,
  OfficialSoundEffectPanel,
  OfficialVoiceDesignPanel,
  OfficialWatermarkPanel,
} from './official-tools'
import {
  taskKey,
  taskLabel,
  type DialogueSpeaker,
  type VoiceModel,
  type VoiceTask,
  type VoiceTaskKind,
} from './types'
import { VoicePackageTeamsPanel } from './voice-package-teams'

const PAGE_SIZE = 20
const PROVIDERS = ['minimax', 'elevenlabs', 'capcut'] as const
const MODELS: Record<string, string> = {
  minimax: 'speech-2.8-hd',
  elevenlabs: 'eleven_multilingual_v2',
  capcut: 'capcut',
}

/**
 * The library endpoint resolves the speech channel by model name, so the picker
 * has to use a model this account can actually reach. The hardcoded table above
 * drifted from the catalogue (`speech-2.8-hd` stopped being served), which made
 * the default MiniMax picker fail before it could list a single voice.
 */
function useVoiceLibraryModel(provider: string): string {
  const query = useQuery({
    queryKey: ['voice-tools-capabilities'],
    queryFn: getUserVoiceCapabilities,
    staleTime: 5 * 60_000,
  })
  const models = query.data?.models ?? []
  const exact = models.find(
    (item) => item.provider === provider && item.purpose === 'tts'
  )
  // Provider-specific first; any resolvable audio model opens the same adapter
  // channel when the account's group does not expose that provider's line.
  return exact?.id ?? models.find((item) => item.purpose === 'tts')?.id ?? ''
}

const KINDS: Array<{ value: VoiceTaskKind; label: string }> = [
  { value: 'tts', label: 'Text to speech' },
  { value: 'stt', label: 'Speech to text' },
  { value: 'dubbing', label: 'Dubbing' },
  { value: 'changer', label: 'Voice changer' },
]

function statusVariant(status?: string) {
  switch (status) {
    case 'completed':
      return 'default' as const
    case 'failed':
      return 'destructive' as const
    default:
      return 'secondary' as const
  }
}

function formatDate(value?: string) {
  if (!value) return '-'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

function HistoryPanel() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [kind, setKind] = useState<VoiceTaskKind>('tts')
  const [page, setPage] = useState(0)
  const [playing, setPlaying] = useState<string | null>(null)
  const [transcript, setTranscript] = useState<{
    id: string
    text: string
  } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<VoiceTask | null>(null)

  const query = useQuery({
    queryKey: ['voice-tools-history', kind, page],
    queryFn: () => listVoiceTasks(kind, page, PAGE_SIZE),
    refetchOnWindowFocus: false,
  })
  const tasks = query.data?.tasks ?? []

  const reload = () => {
    void queryClient.invalidateQueries({
      queryKey: ['voice-tools-history', kind, page],
    })
  }

  const handleRetry = async (task: VoiceTask) => {
    setBusy(taskKey(task))
    try {
      await retryVoiceTask(kind, taskKey(task))
      toast.success(t('Task re-queued'))
      reload()
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const handleDelete = async (task: VoiceTask) => {
    setBusy(taskKey(task))
    try {
      await deleteVoiceTask(kind, taskKey(task))
      toast.success(t('Task deleted'))
      setDeleteTarget(null)
      reload()
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const showTranscript = async (task: VoiceTask) => {
    const id = taskKey(task)
    setBusy(id)
    try {
      const detail = await getVoiceTask(kind, id)
      setTranscript({
        id,
        text: detail.result?.text ?? detail.detail_error ?? '',
      })
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <Card>
      <CardHeader className='flex flex-row items-center justify-between gap-2'>
        <div>
          <CardTitle>{t('Upstream tasks')}</CardTitle>
          <CardDescription>
            {t(
              'Jobs run on the shared provider account. Only administrators can see them.'
            )}
          </CardDescription>
        </div>
        <div className='flex items-center gap-2'>
          <select
            className='border-input bg-background h-8 rounded-md border px-2 text-sm'
            value={kind}
            onChange={(event) => {
              setKind(event.target.value as VoiceTaskKind)
              setPage(0)
            }}
          >
            {KINDS.map((item) => (
              <option key={item.value} value={item.value}>
                {t(item.label)}
              </option>
            ))}
          </select>
          <Button size='sm' variant='outline' onClick={reload}>
            <RefreshCw className='size-4' />
            {t('Refresh')}
          </Button>
        </div>
      </CardHeader>
      <CardContent className='space-y-3'>
        {query.isLoading ? (
          <div className='text-muted-foreground flex items-center gap-2 py-6 text-sm'>
            <Loader2 className='size-4 animate-spin' />
            {t('Loading...')}
          </div>
        ) : null}
        {!query.isLoading && query.error ? (
          <p className='text-destructive text-sm'>
            {(query.error as Error).message}
          </p>
        ) : null}
        {!query.isLoading && !query.error && tasks.length === 0 ? (
          <p className='text-muted-foreground py-6 text-sm'>
            {t('No tasks yet.')}
          </p>
        ) : null}
        {tasks.length > 0 ? (
          <div className='overflow-x-auto rounded-md border'>
            <table className='w-full text-sm'>
              <thead>
                <tr className='bg-muted/50 text-muted-foreground border-b text-left'>
                  <th className='px-3 py-2 font-medium'>{t('Task')}</th>
                  <th className='px-3 py-2 font-medium'>{t('Status')}</th>
                  <th className='px-3 py-2 font-medium'>{t('Provider')}</th>
                  <th className='px-3 py-2 font-medium'>{t('Credits')}</th>
                  <th className='px-3 py-2 font-medium'>{t('Created')}</th>
                  <th className='px-3 py-2 text-right font-medium'>
                    {t('Actions')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {tasks.map((task) => {
                  const id = taskKey(task)
                  const done = task.status === 'completed'
                  return (
                    <tr className='border-b last:border-0' key={id}>
                      <td className='max-w-80 px-3 py-2'>
                        <p className='truncate' title={taskLabel(task)}>
                          {taskLabel(task)}
                        </p>
                        <p className='text-muted-foreground text-xs'>{id}</p>
                      </td>
                      <td className='px-3 py-2'>
                        <Badge variant={statusVariant(task.status)}>
                          {task.status ?? '-'}
                          {task.progress !== undefined && !done
                            ? ` ${task.progress}%`
                            : ''}
                        </Badge>
                        {task.error || task.detail_error ? (
                          <p className='text-destructive mt-1 max-w-56 truncate text-xs'>
                            {task.error ?? task.detail_error}
                          </p>
                        ) : null}
                      </td>
                      <td className='px-3 py-2'>{task.provider ?? '-'}</td>
                      <td className='px-3 py-2'>
                        {task.credits_deducted ?? '-'}
                      </td>
                      <td className='px-3 py-2'>
                        {formatDate(task.created_at)}
                      </td>
                      <td className='px-3 py-2'>
                        <div className='flex justify-end gap-1'>
                          {done && kind !== 'stt' ? (
                            <Button
                              size='sm'
                              variant='outline'
                              onClick={() =>
                                setPlaying(playing === id ? null : id)
                              }
                            >
                              {playing === id ? t('Stop') : t('Play')}
                            </Button>
                          ) : null}
                          {done && kind === 'stt' ? (
                            <Button
                              size='sm'
                              variant='outline'
                              disabled={busy === id}
                              onClick={() => void showTranscript(task)}
                            >
                              {t('Transcript')}
                            </Button>
                          ) : null}
                          {done && kind === 'dubbing' ? (
                            <a
                              className='border-input hover:bg-accent inline-flex h-8 items-center rounded-md border px-3 text-xs font-medium'
                              href={voiceTaskFileUrl(kind, id, 'srt')}
                              rel='noreferrer'
                              target='_blank'
                            >
                              {t('Subtitles')}
                            </a>
                          ) : null}
                          {kind !== 'stt' ? (
                            <Button
                              disabled={busy === id}
                              size='sm'
                              variant='outline'
                              onClick={() => void handleRetry(task)}
                            >
                              {t('Retry')}
                            </Button>
                          ) : null}
                          <Button
                            disabled={busy === id}
                            size='sm'
                            variant='ghost'
                            aria-label={t('Delete')}
                            onClick={() => setDeleteTarget(task)}
                          >
                            <Trash2 className='size-4' />
                          </Button>
                        </div>
                        {playing === id ? (
                          <audio
                            className='mt-2 w-72'
                            controls
                            autoPlay
                            src={voiceTaskFileUrl(kind, id, 'audio')}
                          />
                        ) : null}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : null}
        {transcript ? (
          <div className='space-y-2 rounded-md border p-3'>
            <div className='flex items-center justify-between'>
              <p className='text-sm font-medium'>{t('Transcript')}</p>
              <Button
                size='sm'
                variant='ghost'
                onClick={() => setTranscript(null)}
              >
                {t('Close')}
              </Button>
            </div>
            <Textarea readOnly rows={8} value={transcript.text} />
          </div>
        ) : null}
        <div className='flex items-center justify-between'>
          <Button
            disabled={page === 0 || query.isFetching}
            size='sm'
            variant='outline'
            onClick={() => setPage((prev) => Math.max(0, prev - 1))}
          >
            {t('Previous')}
          </Button>
          <span className='text-muted-foreground text-xs'>
            {t('Page {{page}}', { page: page + 1 })}
          </span>
          <Button
            disabled={!query.data?.has_more || query.isFetching}
            size='sm'
            variant='outline'
            onClick={() => setPage((prev) => prev + 1)}
          >
            {t('Next')}
          </Button>
        </div>
      </CardContent>
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
        title={t('Delete this task and its files?')}
        desc={deleteTarget ? taskLabel(deleteTarget) : ''}
        destructive
        isLoading={Boolean(deleteTarget && busy === taskKey(deleteTarget))}
        handleConfirm={() => {
          if (deleteTarget) void handleDelete(deleteTarget)
        }}
      />
    </Card>
  )
}

function FilePicker({
  accept,
  file,
  onChange,
  label,
}: {
  accept: string
  file: File | null
  onChange: (file: File | null) => void
  label: string
}) {
  const { t } = useTranslation()
  return (
    <label className='border-input hover:bg-accent flex cursor-pointer items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm'>
      <span className='truncate'>{file ? file.name : t(label)}</span>
      <span className='text-muted-foreground text-xs'>
        {file ? `${(file.size / (1 << 20)).toFixed(1)} MB` : t('Choose file')}
      </span>
      <input
        accept={accept}
        className='hidden'
        type='file'
        onChange={(event) => {
          onChange(event.target.files?.[0] ?? null)
          // Allow picking the same file again after a successful submit.
          event.target.value = ''
        }}
      />
    </label>
  )
}

function TranscribePanel() {
  const { t } = useTranslation()
  const [file, setFile] = useState<File | null>(null)
  const [language, setLanguage] = useState('zh')
  const [diarize, setDiarize] = useState(false)
  const [busy, setBusy] = useState(false)

  const submit = async () => {
    if (!file) return
    const form = new FormData()
    form.append('model_id', 'scribe_v3')
    form.append('file', file)
    form.append('language_code', language.trim() || 'zh')
    if (diarize) form.append('diarize', 'true')
    setBusy(true)
    try {
      await createTranscription(form)
      toast.success(t('Transcription queued'))
      setFile(null)
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('Speech to text')}</CardTitle>
        <CardDescription>
          {t(
            'Transcribe audio or video with the upstream Scribe model. Results appear in the task history.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <FilePicker
          accept='audio/*,video/*'
          file={file}
          label='Select audio or video'
          onChange={setFile}
        />
        <div className='flex flex-wrap items-center gap-2'>
          <Input
            className='w-40'
            placeholder={t('Language code')}
            value={language}
            onChange={(event) => setLanguage(event.target.value)}
          />
          <label className='flex items-center gap-2 text-sm'>
            <input
              checked={diarize}
              type='checkbox'
              onChange={(event) => setDiarize(event.target.checked)}
            />
            {t('Speaker diarization')}
          </label>
        </div>
        <Button disabled={!file || busy} onClick={() => void submit()}>
          {busy ? <Loader2 className='size-4 animate-spin' /> : null}
          {t('Start transcription')}
        </Button>
      </CardContent>
    </Card>
  )
}

function DubbingPanel() {
  const { t } = useTranslation()
  const [file, setFile] = useState<File | null>(null)
  const [sourceLang, setSourceLang] = useState('zh')
  const [targetLang, setTargetLang] = useState('en')
  const [provider, setProvider] = useState('minimax')
  const [voiceId, setVoiceId] = useState('')
  const [progress, setProgress] = useState('')
  const [busy, setBusy] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const libraryModel = useVoiceLibraryModel(provider)

  const submit = async () => {
    if (!file || !voiceId.trim()) return
    setBusy(true)
    try {
      const { upload_id, chunk_size } = await initDubbingUpload()
      const total = Math.ceil(file.size / chunk_size)
      for (let index = 0; index < total; index += 1) {
        const start = index * chunk_size
        const chunk = file.slice(start, Math.min(start + chunk_size, file.size))
        setProgress(
          t('Uploading {{done}}/{{total}}', { done: index + 1, total })
        )
        await uploadDubbingChunk(upload_id, index, chunk)
      }
      const form = new FormData()
      form.append('upload_id', upload_id)
      form.append('total_chunks', String(total))
      form.append('filename', file.name)
      form.append('content_type', file.type || '')
      form.append('source_language', sourceLang.trim())
      form.append('target_language', targetLang.trim())
      form.append('provider', provider)
      form.append('voice_id', voiceId.trim())
      setProgress(t('Starting dubbing...'))
      await completeDubbingUpload(form)
      toast.success(t('Dubbing queued'))
      setFile(null)
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setProgress('')
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('AI dubbing')}</CardTitle>
        <CardDescription>
          {t(
            'Translate and re-voice an audio or video file. Large files upload in chunks.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <FilePicker
          accept='audio/*,video/*'
          file={file}
          label='Select audio or video'
          onChange={setFile}
        />
        <div className='flex flex-wrap gap-2'>
          <Input
            className='w-32'
            placeholder={t('Source language')}
            value={sourceLang}
            onChange={(event) => setSourceLang(event.target.value)}
          />
          <Input
            className='w-32'
            placeholder={t('Target language')}
            value={targetLang}
            onChange={(event) => setTargetLang(event.target.value)}
          />
          <select
            className='border-input bg-background h-9 rounded-md border px-2 text-sm'
            value={provider}
            onChange={(event) => setProvider(event.target.value)}
          >
            {PROVIDERS.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
          <Input
            className='min-w-56 flex-1'
            placeholder={t('Voice ID')}
            value={voiceId}
            onChange={(event) => setVoiceId(event.target.value)}
          />
          <Button
            type='button'
            variant='outline'
            disabled={!libraryModel}
            onClick={() => setPickerOpen(true)}
          >
            {t('Voice library')}
          </Button>
        </div>
        <VoiceLibraryDialog
          open={pickerOpen}
          onOpenChange={setPickerOpen}
          model={libraryModel}
          group=''
          provider={provider as 'elevenlabs' | 'minimax' | 'capcut'}
          onSelect={(voice) => setVoiceId(voice.voice_id)}
        />
        <Button
          disabled={!file || !voiceId.trim() || busy}
          onClick={() => void submit()}
        >
          {busy ? <Loader2 className='size-4 animate-spin' /> : null}
          {t('Start dubbing')}
        </Button>
        {progress ? (
          <p className='text-muted-foreground text-xs'>{progress}</p>
        ) : null}
      </CardContent>
    </Card>
  )
}

function VoiceChangerPanel() {
  const { t } = useTranslation()
  const [file, setFile] = useState<File | null>(null)
  const [voiceId, setVoiceId] = useState('')
  const [model, setModel] = useState('eleven_multilingual_sts_v2')
  const [removeNoise, setRemoveNoise] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const libraryModel = useVoiceLibraryModel('elevenlabs')
  const modelsQuery = useQuery({
    queryKey: ['voice-tools-models'],
    queryFn: listVoiceModels,
    staleTime: 5 * 60_000,
  })
  const conversionModels = (modelsQuery.data ?? []).filter(
    (item) => item.can_do_voice_conversion
  )

  const submit = async () => {
    if (!file || !voiceId.trim()) return
    const form = new FormData()
    form.append('audio', file)
    form.append('voice_id', voiceId.trim())
    form.append('model_id', model)
    form.append('remove_background_noise', String(removeNoise))
    setBusy(true)
    try {
      await createVoiceChanger(form)
      toast.success(t('Voice conversion queued'))
      setFile(null)
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('Voice changer')}</CardTitle>
        <CardDescription>
          {t(
            'Re-voice a clip with an ElevenLabs voice. Maximum 5 minutes per file.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <FilePicker
          accept='audio/*'
          file={file}
          label='Select audio'
          onChange={setFile}
        />
        <div className='flex flex-wrap items-center gap-2'>
          <Input
            className='min-w-56 flex-1'
            placeholder={t('Target ElevenLabs voice ID')}
            value={voiceId}
            onChange={(event) => setVoiceId(event.target.value)}
          />
          <Button
            type='button'
            variant='outline'
            disabled={!libraryModel}
            onClick={() => setPickerOpen(true)}
          >
            {t('Voice library')}
          </Button>
          {conversionModels.length > 0 ? (
            <select
              className='border-input bg-background h-9 w-64 rounded-md border px-2 text-sm'
              value={model}
              onChange={(event) => setModel(event.target.value)}
            >
              {conversionModels.map((item) => (
                <option key={item.model_id} value={item.model_id}>
                  {item.name ?? item.model_id}
                </option>
              ))}
            </select>
          ) : (
            <Input
              className='w-64'
              value={model}
              onChange={(event) => setModel(event.target.value)}
            />
          )}
          <label className='flex items-center gap-2 text-sm'>
            <input
              checked={removeNoise}
              type='checkbox'
              onChange={(event) => setRemoveNoise(event.target.checked)}
            />
            {t('Remove background noise')}
          </label>
        </div>
        <Button
          disabled={!file || !voiceId.trim() || busy}
          onClick={() => void submit()}
        >
          {busy ? <Loader2 className='size-4 animate-spin' /> : null}
          {t('Convert voice')}
        </Button>
      </CardContent>
      <VoiceLibraryDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        model={libraryModel}
        group=''
        provider='elevenlabs'
        onSelect={(voice) => setVoiceId(voice.voice_id)}
      />
    </Card>
  )
}

function parseSpeakers(text: string): string[] {
  const names = new Set<string>()
  for (const line of text.split('\n')) {
    const match = line.match(/^\s*([^:：]{1,40})\s*[:：]\s*\S/)
    if (match?.[1]) names.add(match[1].trim())
  }
  return [...names]
}

function DialoguePanel() {
  const { t } = useTranslation()
  const [text, setText] = useState('')
  const [name, setName] = useState('')
  const [pause, setPause] = useState('0')
  const [config, setConfig] = useState<Record<string, DialogueSpeaker>>({})
  const [busy, setBusy] = useState(false)
  const [pickerSpeaker, setPickerSpeaker] = useState<string | null>(null)
  const speakers = useMemo(() => parseSpeakers(text), [text])

  const speakerConfig = (speaker: string): DialogueSpeaker =>
    config[speaker] ?? {
      provider: 'minimax',
      voice_id: '',
      model_id: MODELS.minimax,
      language_code: 'zh',
    }

  const update = (speaker: string, patch: Partial<DialogueSpeaker>) => {
    const current = speakerConfig(speaker)
    const next = { ...current, ...patch }
    if (patch.provider) {
      next.model_id = MODELS[patch.provider] ?? next.model_id
    }
    setConfig((prev) => ({ ...prev, [speaker]: next }))
  }

  const pickerProvider = pickerSpeaker
    ? speakerConfig(pickerSpeaker).provider
    : 'elevenlabs'
  const libraryModel = useVoiceLibraryModel(pickerProvider)

  const submit = async () => {
    if (speakers.length < 2) {
      toast.error(t('A dialogue needs at least two speakers.'))
      return
    }
    const missing = speakers.find(
      (speaker) => !speakerConfig(speaker).voice_id.trim()
    )
    if (missing) {
      toast.error(t('Choose a voice for {{name}}', { name: missing }))
      return
    }
    const speakersPayload: Record<string, DialogueSpeaker> = {}
    for (const speaker of speakers) {
      speakersPayload[speaker] = speakerConfig(speaker)
    }
    setBusy(true)
    try {
      await createDialogue({
        text,
        speakers: speakersPayload,
        pause_between_turns: Number(pause) || 0,
        name: name.trim() || undefined,
      })
      toast.success(t('Dialogue queued'))
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('Multi-speaker dialogue')}</CardTitle>
        <CardDescription>
          {t(
            'Write “Name: line” turns and give every speaker their own provider, voice and language.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <Textarea
          rows={7}
          placeholder={'Alice: 你好，最近怎么样？\nBob: 挺好的，谢谢关心。'}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <div className='flex flex-wrap gap-2'>
          <Input
            className='w-56'
            placeholder={t('Task name (optional)')}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <Input
            className='w-40'
            placeholder={t('Pause between turns (seconds)')}
            value={pause}
            onChange={(event) => setPause(event.target.value)}
          />
        </div>
        {speakers.map((speaker) => {
          const current = speakerConfig(speaker)
          return (
            <div
              className='grid gap-2 rounded-md border p-2 sm:grid-cols-4'
              key={speaker}
            >
              <p className='self-center truncate text-sm font-medium'>
                {speaker}
              </p>
              <select
                className='border-input bg-background h-9 rounded-md border px-2 text-sm'
                value={current.provider}
                onChange={(event) =>
                  update(speaker, {
                    provider: event.target.value as DialogueSpeaker['provider'],
                  })
                }
              >
                {PROVIDERS.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
              <div className='flex items-center gap-1'>
                <Input
                  placeholder={t('Voice ID')}
                  value={current.voice_id}
                  onChange={(event) =>
                    update(speaker, { voice_id: event.target.value })
                  }
                />
                <Button
                  type='button'
                  size='sm'
                  variant='outline'
                  disabled={!libraryModel}
                  onClick={() => setPickerSpeaker(speaker)}
                >
                  {t('Voice library')}
                </Button>
              </div>
              <Input
                placeholder={t('Language code')}
                value={current.language_code}
                onChange={(event) =>
                  update(speaker, { language_code: event.target.value })
                }
              />
            </div>
          )
        })}
        <Button disabled={busy || !text.trim()} onClick={() => void submit()}>
          {busy ? <Loader2 className='size-4 animate-spin' /> : null}
          {t('Generate dialogue')}
        </Button>
      </CardContent>
      {pickerSpeaker ? (
        <VoiceLibraryDialog
          open
          onOpenChange={(open) => {
            if (!open) setPickerSpeaker(null)
          }}
          model={libraryModel}
          group=''
          provider={speakerConfig(pickerSpeaker).provider}
          onSelect={(voice) =>
            update(pickerSpeaker, { voice_id: voice.voice_id })
          }
        />
      ) : null}
    </Card>
  )
}

function ModelsPanel() {
  const { t } = useTranslation()
  const query = useQuery({
    queryKey: ['voice-tools-models'],
    queryFn: listVoiceModels,
    staleTime: 5 * 60_000,
  })
  const models: VoiceModel[] = query.data ?? []

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('Upstream models')}</CardTitle>
        <CardDescription>
          {t(
            'Read-only catalog of the speech models available on the upstream account.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        {query.isLoading ? (
          <div className='text-muted-foreground flex items-center gap-2 py-6 text-sm'>
            <Loader2 className='size-4 animate-spin' />
            {t('Loading...')}
          </div>
        ) : null}
        {query.error ? (
          <p className='text-destructive text-sm'>
            {(query.error as Error).message}
          </p>
        ) : null}
        {!query.isLoading && !query.error ? (
          <div className='overflow-x-auto rounded-md border'>
            <table className='w-full text-sm'>
              <thead>
                <tr className='bg-muted/50 text-muted-foreground border-b text-left'>
                  <th className='px-3 py-2 font-medium'>{t('Model')}</th>
                  <th className='px-3 py-2 font-medium'>{t('Capabilities')}</th>
                  <th className='px-3 py-2 font-medium'>
                    {t('Max characters')}
                  </th>
                  <th className='px-3 py-2 font-medium'>{t('Cost factor')}</th>
                  <th className='px-3 py-2 font-medium'>{t('Description')}</th>
                </tr>
              </thead>
              <tbody>
                {models.map((model) => (
                  <tr className='border-b last:border-0' key={model.model_id}>
                    <td className='px-3 py-2'>
                      <p className='font-medium'>
                        {model.name ?? model.model_id}
                      </p>
                      <p className='text-muted-foreground text-xs'>
                        {model.model_id}
                      </p>
                    </td>
                    <td className='px-3 py-2'>
                      <div className='flex flex-wrap gap-1'>
                        {model.can_do_text_to_speech ? (
                          <Badge variant='secondary'>
                            {t('Text to speech')}
                          </Badge>
                        ) : null}
                        {model.can_do_voice_conversion ? (
                          <Badge variant='secondary'>
                            {t('Voice conversion')}
                          </Badge>
                        ) : null}
                      </div>
                    </td>
                    <td className='px-3 py-2'>
                      {model.maximum_text_length_per_request ?? '-'}
                    </td>
                    <td className='px-3 py-2'>
                      {model.token_cost_factor ?? '-'}
                    </td>
                    <td className='max-w-96 truncate px-3 py-2'>
                      {model.description ?? '-'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}

function SharedAccountVoiceTools() {
  const { t } = useTranslation()
  const { status } = useStatus()
  const musicEnabled = isSidebarModuleEnabledFromStatus(
    status as Record<string, unknown> | null,
    'chat',
    'music',
    false
  )
  const libraryModel = useVoiceLibraryModel('elevenlabs')
  const official = useOfficialVoiceCapabilities(
    libraryModel,
    OFFICIAL_VOICE_GROUP
  )
  return (
    <div className='mx-auto w-full max-w-6xl space-y-4 p-4'>
      <div>
        <h1 className='text-xl font-semibold'>
          {t('Shared account operations')}
        </h1>
        <p className='text-muted-foreground text-sm'>
          {t(
            'Speech-to-text, dubbing, voice conversion and dialogue run on the upstream speech account.'
          )}
        </p>
      </div>
      <Tabs defaultValue='history'>
        <TabsList>
          <TabsTrigger value='history'>{t('Task history')}</TabsTrigger>
          {!official.isFish ? (
            <TabsTrigger value='library'>{t('Shared voice pool')}</TabsTrigger>
          ) : null}
          <TabsTrigger value='official-clones'>
            {t('Official clones')}
          </TabsTrigger>
          <TabsTrigger value='official-accounts'>
            {t('Official accounts')}
          </TabsTrigger>
          <TabsTrigger value='voice-package-teams'>
            {t('Voice package teams')}
          </TabsTrigger>
          <TabsTrigger value='stt'>{t('Speech to text')}</TabsTrigger>
          <TabsTrigger value='dubbing'>{t('AI dubbing')}</TabsTrigger>
          {official.supports('voice_changer') ? (
            <TabsTrigger value='changer'>{t('Voice changer')}</TabsTrigger>
          ) : null}
          <TabsTrigger value='dialogue'>{t('Dialogue')}</TabsTrigger>
          {official.supports('sound_generation') ? (
            <TabsTrigger value='sfx'>{t('Sound effects')}</TabsTrigger>
          ) : null}
          {musicEnabled && official.supports('music') ? (
            <TabsTrigger value='music'>{t('Music')}</TabsTrigger>
          ) : null}
          {official.supports('voice_design') ? (
            <TabsTrigger value='voice-design'>{t('Voice Design')}</TabsTrigger>
          ) : null}
          {official.supports('audio_isolation') ? (
            <TabsTrigger value='isolation'>{t('Audio isolation')}</TabsTrigger>
          ) : null}
          <TabsTrigger value='alignment'>{t('Forced alignment')}</TabsTrigger>
          <TabsTrigger value='watermark'>{t('Watermark check')}</TabsTrigger>
          {official.supports('realtime_stt') ? (
            <TabsTrigger value='live-stt'>
              {t('Live transcription')}
            </TabsTrigger>
          ) : null}
          <TabsTrigger value='models'>{t('Models')}</TabsTrigger>
        </TabsList>
        <TabsContent value='history'>
          <HistoryPanel />
        </TabsContent>
        <TabsContent value='library'>
          {!official.isFish ? <LibraryPoolPanel /> : null}
        </TabsContent>
        <TabsContent value='official-clones'>
          <OfficialClonesPanel fish={official.isFish} />
        </TabsContent>
        <TabsContent value='official-accounts'>
          <OfficialAccountsPanel />
        </TabsContent>
        <TabsContent value='voice-package-teams'>
          <VoicePackageTeamsPanel />
        </TabsContent>
        <TabsContent value='stt'>
          <TranscribePanel />
        </TabsContent>
        <TabsContent value='dubbing'>
          <DubbingPanel />
        </TabsContent>
        <TabsContent value='changer'>
          {official.supports('voice_changer') ? <VoiceChangerPanel /> : null}
        </TabsContent>
        <TabsContent value='dialogue'>
          <DialoguePanel />
        </TabsContent>
        <TabsContent value='sfx'>
          {official.supports('sound_generation') ? (
            <OfficialSoundEffectPanel />
          ) : null}
        </TabsContent>
        <TabsContent value='music'>
          {musicEnabled && official.supports('music') ? (
            <OfficialMusicPanel />
          ) : null}
        </TabsContent>
        <TabsContent value='voice-design'>
          {official.supports('voice_design') ? (
            <OfficialVoiceDesignPanel />
          ) : null}
        </TabsContent>
        <TabsContent value='isolation'>
          {official.supports('audio_isolation') ? (
            <OfficialAudioIsolationPanel />
          ) : null}
        </TabsContent>
        <TabsContent value='alignment'>
          <OfficialForcedAlignmentPanel />
        </TabsContent>
        <TabsContent value='watermark'>
          <OfficialWatermarkPanel />
        </TabsContent>
        <TabsContent value='live-stt'>
          {official.supports('realtime_stt') ? (
            <RealtimeTranscribePanel variant='shared' />
          ) : null}
        </TabsContent>
        <TabsContent value='models'>
          <ModelsPanel />
        </TabsContent>
      </Tabs>
    </div>
  )
}

/**
 * Admin-only upstream console. Every user-facing voice action now lives in the
 * standalone workbench at /voice-studio, so a direct visit from a normal user
 * is forwarded there instead of showing an empty shell.
 */
export function VoiceTools() {
  const role = useAuthStore((state) => state.auth.user?.role ?? 0)
  const navigate = useNavigate()
  useEffect(() => {
    if (role < ROLE.ADMIN) void navigate({ to: '/voice-studio', replace: true })
  }, [navigate, role])
  if (role < ROLE.ADMIN) return null
  return <SharedAccountVoiceTools />
}
