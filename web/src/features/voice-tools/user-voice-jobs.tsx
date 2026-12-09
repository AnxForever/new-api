/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.
*/
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Play } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { CopyButton } from '@/components/copy-button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { synthesizeSpeech } from '@/features/playground/api'
import { VoiceLibraryDialog } from '@/features/playground/components/voice/voice-library-dialog'
import { toastSpeechError } from '@/features/playground/lib/speech-error-toast'
import {
  getVoiceRouteFamily,
  voiceProvidersMatch,
} from '@/features/playground/lib/voice/voice-model-options'
import type { VoiceLibraryItem } from '@/features/playground/types'
import { toIntlLocale } from '@/i18n/languages'
import { isCreatorStudio } from '@/lib/creator-studio'

import {
  createUserVoiceJob,
  deleteUserVoiceJob,
  getUserVoiceJob,
  listUserVoiceJobArtifacts,
  listUserVoiceJobs,
  retryUserVoiceJob,
  type UserVoiceCapabilities,
} from './api'
import { TranscriptionPreview } from './transcription-preview'
import type { UserVoiceArtifact, UserVoiceJob, UserVoiceJobKind } from './types'
import { useUserVoiceContext } from './use-user-voice-context'

const PAGE_SIZE = 20
const ELEVEN_V4_MODEL = ['eleven', 'v4'].join('_')
const VIBI_TTS_MODEL_LIMITS: Record<string, number> = {
  [ELEVEN_V4_MODEL]: 10_000,
  [`${ELEVEN_V4_MODEL}_turbo`]: 10_000,
  eleven_v3: 5_000,
  eleven_v3_conversational: 5_000,
  eleven_multilingual_v2: 10_000,
  eleven_flash_v2_5: 40_000,
  eleven_turbo_v2_5: 40_000,
  eleven_turbo_v2: 30_000,
  eleven_flash_v2: 30_000,
  eleven_storytel_v2: 10_000,
  'speech-2.8-hd': 10_000,
  'speech-2.8-turbo': 10_000,
  'speech-2.6-hd': 10_000,
  'speech-2.6-turbo': 10_000,
  'speech-2.5-hd-preview': 10_000,
  'speech-2.5-turbo-preview': 10_000,
  'speech-02-hd': 10_000,
  'speech-02-turbo': 10_000,
  'speech-01-hd': 10_000,
  'speech-01-turbo': 10_000,
  capcut: 10_000,
}
const KIND_OPTIONS: Array<{ value: UserVoiceJobKind | 'all'; label: string }> =
  [
    { value: 'all', label: 'All jobs' },
    { value: 'tts', label: 'Long TTS' },
    { value: 'dialogue', label: 'Dialogue' },
    { value: 'stt', label: 'Speech to text' },
    { value: 'changer', label: 'Voice changer' },
    { value: 'dubbing', label: 'AI dubbing' },
  ]

type Provider = 'elevenlabs' | 'minimax' | 'capcut'
type JobAction = 'tts' | 'dialogue' | 'stt' | 'changer' | 'dubbing'
type VoiceModelCapability = UserVoiceCapabilities['models'][number]

function taskId(job: UserVoiceJob): string {
  return job.id || job.task_id || ''
}

function providerFromVoice(voice: VoiceLibraryItem): Provider | undefined {
  const routeFamily = getVoiceRouteFamily(voice.provider)
  return routeFamily === 'official' ? 'elevenlabs' : routeFamily
}

const VOICE_LANGUAGE_CODES: Array<[string, string]> = [
  ['chinese', 'zh'],
  ['english', 'en'],
  ['japanese', 'ja'],
  ['korean', 'ko'],
  ['spanish', 'es'],
  ['portuguese', 'pt'],
  ['french', 'fr'],
  ['german', 'de'],
  ['italian', 'it'],
  ['dutch', 'nl'],
  ['russian', 'ru'],
  ['vietnamese', 'vi'],
  ['indonesian', 'id'],
  ['thai', 'th'],
  ['turkish', 'tr'],
  ['arabic', 'ar'],
  ['hindi', 'hi'],
]

function languageFromVoice(
  voice: VoiceLibraryItem,
  provider: Provider
): string | undefined {
  const language = voice.labels?.language?.trim()
  if (!language) return undefined
  if (provider === 'minimax') return language
  if (/^[a-z]{2,3}$/i.test(language)) return language.toLowerCase()
  const normalized = language.toLowerCase()
  return VOICE_LANGUAGE_CODES.find(([name]) => normalized.startsWith(name))?.[1]
}

function providerForModel(
  modelId: string,
  models: VoiceModelCapability[]
): Provider | undefined {
  const model = models.find(
    (candidate) => candidate.id === modelId && candidate.purpose === 'tts'
  )
  const routeFamily = getVoiceRouteFamily(model?.provider)
  return routeFamily === 'official' ? 'elevenlabs' : routeFamily
}

function upstreamModelId(
  modelId: string,
  models: VoiceModelCapability[]
): string {
  const model = models.find((candidate) => candidate.id === modelId)
  return model?.upstream_id ?? model?.id ?? ''
}

function modelOptions(
  models: VoiceModelCapability[]
): Array<{ value: string; label: string }> {
  return models
    .filter(
      (model) =>
        model.purpose === 'tts' && Boolean(providerForModel(model.id, models))
    )
    .filter(
      (model) =>
        VIBI_TTS_MODEL_LIMITS[model.upstream_id ?? model.id] !== undefined
    )
    .map((model) => ({ value: model.id, label: model.id }))
}

function maxCharactersForModel(
  modelId: string,
  models: VoiceModelCapability[]
): number {
  return VIBI_TTS_MODEL_LIMITS[upstreamModelId(modelId, models)] ?? 10_000
}

function availableProviders(models: VoiceModelCapability[]): Provider[] {
  return (['elevenlabs', 'minimax', 'capcut'] as const).filter((provider) =>
    modelOptions(models).some(
      (model) => providerForModel(model.value, models) === provider
    )
  )
}

function normalizedStatus(status: string): string {
  switch (status.toLowerCase()) {
    case 'not_start':
    case 'queued':
    case 'pending':
      return 'queued'
    case 'submitted':
    case 'in_progress':
    case 'processing':
      return 'processing'
    case 'success':
    case 'completed':
      return 'completed'
    case 'failure':
    case 'failed':
      return 'failed'
    default:
      return 'unknown'
  }
}

function statusStyle(status: string): string {
  switch (status) {
    case 'completed':
      return 'bg-primary text-primary-foreground'
    case 'failed':
      return 'bg-destructive text-destructive-foreground'
    case 'unknown':
      return 'bg-muted text-muted-foreground'
    default:
      return 'bg-secondary text-secondary-foreground'
  }
}

function sameOriginArtifactUrl(url: string): string | undefined {
  try {
    const result = new URL(url, window.location.origin)
    if (result.origin !== window.location.origin) return undefined
    return result.href
  } catch {
    return undefined
  }
}

export function UserVoiceJobs() {
  const { t } = useTranslation()
  const [activeTab, setActiveTab] = useState('tasks')
  const {
    session,
    group,
    capabilities,
    actionReady,
    actionReason,
    actionModel,
  } = useUserVoiceContext()
  return (
    <div className='space-y-4'>
      <p className='text-muted-foreground text-xs'>
        {t(
          'Voice jobs may reserve account quota before processing. Final charges are reconciled against provider-reported usage.'
        )}
      </p>
      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <div className='overflow-x-auto'>
          <TabsList>
            <TabsTrigger value='tasks'>{t('My tasks')}</TabsTrigger>
            <TabsTrigger value='tts'>{t('Long TTS')}</TabsTrigger>
            <TabsTrigger value='dialogue'>{t('Dialogue')}</TabsTrigger>
            <TabsTrigger value='stt'>{t('Speech to text')}</TabsTrigger>
            <TabsTrigger value='changer'>{t('Voice changer')}</TabsTrigger>
            <TabsTrigger value='dubbing'>{t('AI dubbing')}</TabsTrigger>
          </TabsList>
        </div>
        <TabsContent value='tasks'>
          <OwnedTaskList
            session={session}
            actions={capabilities.data?.actions ?? []}
          />
        </TabsContent>
        <TabsContent value='tts'>
          <ActionUnavailable
            action='tts'
            ready={actionReady('tts')}
            reason={actionReason('tts')}
            checking={capabilities.isLoading}
            error={capabilities.error as Error | null}
            onRetry={() => void capabilities.refetch()}
          >
            <LongTtsForm
              group={group}
              billingModel={actionModel('tts') ?? ''}
              models={capabilities.data?.models ?? []}
            />
          </ActionUnavailable>
        </TabsContent>
        <TabsContent value='dialogue'>
          <ActionUnavailable
            action='dialogue'
            ready={actionReady('dialogue')}
            reason={actionReason('dialogue')}
            checking={capabilities.isLoading}
            error={capabilities.error as Error | null}
            onRetry={() => void capabilities.refetch()}
          >
            <DialogueForm
              group={group}
              billingModel={actionModel('dialogue') ?? ''}
              models={capabilities.data?.models ?? []}
            />
          </ActionUnavailable>
        </TabsContent>
        <TabsContent value='stt'>
          <ActionUnavailable
            action='stt'
            ready={actionReady('stt')}
            reason={actionReason('stt')}
            checking={capabilities.isLoading}
            error={capabilities.error as Error | null}
            onRetry={() => void capabilities.refetch()}
          >
            <TranscriptionForm
              billingModel={actionModel('stt') ?? ''}
              limits={capabilities.data?.limits}
            />
          </ActionUnavailable>
        </TabsContent>
        <TabsContent value='changer'>
          <ActionUnavailable
            action='changer'
            ready={actionReady('changer')}
            reason={actionReason('changer')}
            checking={capabilities.isLoading}
            error={capabilities.error as Error | null}
            onRetry={() => void capabilities.refetch()}
          >
            <MediaTaskForm
              kind='changer'
              group={group}
              billingModel={actionModel('changer') ?? ''}
              models={capabilities.data?.models ?? []}
              limits={capabilities.data?.limits}
            />
          </ActionUnavailable>
        </TabsContent>
        <TabsContent value='dubbing'>
          <ActionUnavailable
            action='dubbing'
            ready={actionReady('dubbing')}
            reason={actionReason('dubbing')}
            checking={capabilities.isLoading}
            error={capabilities.error as Error | null}
            onRetry={() => void capabilities.refetch()}
          >
            <MediaTaskForm
              kind='dubbing'
              group={group}
              billingModel={actionModel('dubbing') ?? ''}
              models={capabilities.data?.models ?? []}
              limits={capabilities.data?.limits}
            />
          </ActionUnavailable>
        </TabsContent>
      </Tabs>
    </div>
  )
}

export function ActionUnavailable(props: {
  action: UserVoiceJobKind
  ready: boolean
  reason?: string
  checking: boolean
  error: Error | null
  onRetry: () => void
  children: ReactNode
}) {
  const { t } = useTranslation()
  if (props.ready) return props.children
  if (props.checking) {
    return (
      <p role='status' className='text-muted-foreground text-sm'>
        {t('Checking provider settings…')}
      </p>
    )
  }
  if (props.error) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>{t(props.action)}</CardTitle>
          <CardDescription>
            {t(
              'Could not check whether this feature is available. Check your network and tap Retry.'
            )}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant='outline' onClick={props.onRetry}>
            {t('Retry')}
          </Button>
        </CardContent>
      </Card>
    )
  }
  let copy =
    'The site does not offer this feature right now. Use Single line or Long speech instead.'
  if (props.reason === 'group_unavailable') {
    copy =
      'None of your groups include this feature. Contact the site owner in the QQ group to have it opened for your account.'
  } else if (props.reason === 'pricing_not_configured') {
    copy =
      'This feature has no price set yet, so it cannot be used. Contact the site owner in the QQ group.'
  } else if (props.reason === 'preflight_budget_not_configured') {
    copy =
      'This feature is not switched on for the site yet. Contact the site owner in the QQ group.'
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t(props.action)}</CardTitle>
        <CardDescription>{t(copy)}</CardDescription>
      </CardHeader>
    </Card>
  )
}

function ownedModels(models: VoiceModelCapability[], provider?: Provider) {
  return modelOptions(models).filter(
    (model) => !provider || providerForModel(model.value, models) === provider
  )
}

function useOwnedTaskSubmission() {
  const queryClient = useQueryClient()
  return async (
    kind: JobAction,
    payload: FormData | Record<string, unknown>
  ) => {
    const job = await createUserVoiceJob(kind, payload)
    await queryClient.invalidateQueries({ queryKey: ['my-vibi-voice-tasks'] })
    return job
  }
}

// Beginners do not know that Chinese is "zh" (or "Chinese (Mandarin)" for
// MiniMax). Offer the common languages by name; "Other" keeps a free field for
// the rare case the list misses.
const LANGUAGE_CHOICES = [
  { code: 'zh', minimax: 'Chinese (Mandarin)', label: 'Chinese' },
  { code: 'en', minimax: 'English', label: 'English' },
  { code: 'ja', minimax: 'Japanese', label: 'Japanese' },
  { code: 'ko', minimax: 'Korean', label: 'Korean' },
  { code: 'yue', minimax: 'Cantonese', label: 'Cantonese' },
  { code: 'es', minimax: 'Spanish', label: 'Spanish' },
  { code: 'fr', minimax: 'French', label: 'French' },
  { code: 'de', minimax: 'German', label: 'German' },
  { code: 'ru', minimax: 'Russian', label: 'Russian' },
] as const
const OTHER_LANGUAGE = '__other__'

function LanguageInput(props: {
  provider?: Provider
  value: string
  onChange: (value: string) => void
  label: string
  maxLength?: number
}) {
  const { t } = useTranslation()
  const minimax = props.provider === 'minimax'
  const valueOf = (choice: (typeof LANGUAGE_CHOICES)[number]) =>
    minimax ? choice.minimax : choice.code
  const known = LANGUAGE_CHOICES.some(
    (choice) => valueOf(choice) === props.value
  )
  const [other, setOther] = useState(!known && props.value !== '')
  const selected = known && !other ? props.value : OTHER_LANGUAGE
  const items = [
    ...LANGUAGE_CHOICES.map((choice) => ({
      value: valueOf(choice),
      label: t(choice.label),
    })),
    { value: OTHER_LANGUAGE, label: t('Other (type it in)') },
  ]
  return (
    <label className='space-y-1 text-sm'>
      <span>{t(props.label)}</span>
      <Select
        items={items}
        value={selected}
        onValueChange={(value) => {
          if (!value) return
          if (value === OTHER_LANGUAGE) {
            setOther(true)
            return
          }
          setOther(false)
          props.onChange(value)
        }}
      >
        <SelectTrigger className='w-full'>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {selected === OTHER_LANGUAGE ? (
        <Input
          autoComplete='off'
          maxLength={props.maxLength ?? 20}
          placeholder={minimax ? 'English' : 'en'}
          value={props.value}
          onChange={(event) => props.onChange(event.target.value)}
        />
      ) : null}
    </label>
  )
}

function VoicePicker(props: {
  group: string
  model: string
  voice?: VoiceLibraryItem
  provider: Provider
  label: string
  onSelect: (voice: VoiceLibraryItem) => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <>
      <div className='flex min-w-0 items-center gap-2'>
        <div className='min-w-0 flex-1 rounded-md border px-3 py-2 text-sm'>
          <div className='truncate font-medium'>
            {props.voice?.name ?? t('Choose a voice')}
          </div>
          {props.voice ? (
            <div className='text-muted-foreground truncate text-xs'>
              {props.provider} · {props.voice.voice_id}
            </div>
          ) : null}
        </div>
        <Button
          type='button'
          variant='outline'
          onClick={() => setOpen(true)}
          disabled={!props.model}
        >
          {t(props.label)}
        </Button>
      </div>
      {props.model ? (
        <VoiceLibraryDialog
          open={open}
          onOpenChange={setOpen}
          model={props.model}
          group={props.group}
          provider={props.provider}
          onSelect={(voice) =>
            props.onSelect({
              ...voice,
              provider: voice.provider ?? props.provider,
            })
          }
        />
      ) : null}
    </>
  )
}

function ProviderModelPicker(props: {
  models: Array<{ value: string; label: string }>
  value: string
  onChange: (value: string) => void
  label: string
}) {
  const { t } = useTranslation()
  return (
    <label className='space-y-1 text-sm'>
      <span>{t(props.label)}</span>
      <Select
        value={props.value}
        onValueChange={(value) => value && props.onChange(value)}
      >
        <SelectTrigger className='w-full' aria-label={t(props.label)}>
          <SelectValue placeholder={t('Choose a model')} />
        </SelectTrigger>
        <SelectContent>
          {props.models.map((model) => (
            <SelectItem key={model.value} value={model.value}>
              {model.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  )
}

function ProviderModelAndVoice(props: {
  group: string
  models: VoiceModelCapability[]
  label: string
  model: string
  setModel: (value: string) => void
  voice?: VoiceLibraryItem
  onVoice: (voice: VoiceLibraryItem) => void
}) {
  const { t } = useTranslation()
  const models = ownedModels(props.models)
  const engine = providerForModel(props.model, props.models)
  const engineModels = ownedModels(props.models, engine)
  const voiceProvider = props.voice ? providerFromVoice(props.voice) : undefined
  const mismatchedVoice = Boolean(
    props.voice &&
    engine &&
    voiceProvider &&
    !voiceProvidersMatch(engine, voiceProvider)
  )

  return (
    <Card className='space-y-3 p-4'>
      <CardHeader className='p-0'>
        <CardTitle className='text-base'>{t(props.label)}</CardTitle>
        <CardDescription>
          {t(
            'Choose a model and a voice from the available account. The list is filtered by your access and model settings.'
          )}
        </CardDescription>
      </CardHeader>
      {models.length === 0 ? (
        <p role='status' className='text-muted-foreground text-sm'>
          {t('No enabled speech models are available for this account.')}
        </p>
      ) : null}
      <ProviderModelPicker
        models={engineModels}
        value={
          engineModels.some((model) => model.value === props.model)
            ? props.model
            : ''
        }
        onChange={props.setModel}
        label='Model'
      />
      {engine ? (
        <VoicePicker
          group={props.group}
          model={props.model}
          voice={props.voice}
          provider={engine}
          label='Voice library'
          onSelect={props.onVoice}
        />
      ) : null}
      {mismatchedVoice ? (
        <p role='alert' className='text-destructive text-sm'>
          {t(
            'This voice belongs to another provider. Choose a voice from the selected provider to continue.'
          )}
        </p>
      ) : null}
    </Card>
  )
}

export function LongTtsForm(props: {
  group: string
  billingModel: string
  models: VoiceModelCapability[]
}) {
  const { t } = useTranslation()
  const submit = useOwnedTaskSubmission()
  const [model, setModel] = useState('')
  const [voice, setVoice] = useState<VoiceLibraryItem>()
  const [text, setText] = useState('')
  const [language, setLanguage] = useState('zh')
  const [exportTranscript, setExportTranscript] = useState(false)
  const [busy, setBusy] = useState(false)
  const provider = providerForModel(model, props.models)
  const voiceProvider = voice && providerFromVoice(voice)

  useEffect(() => {
    if (provider === 'minimax') {
      setLanguage((current) =>
        current === 'zh' ? 'Chinese (Mandarin)' : current
      )
    } else if (provider === 'elevenlabs' || provider === 'capcut') {
      setLanguage((current) =>
        current === 'Chinese (Mandarin)' ? 'zh' : current
      )
    }
  }, [provider])

  const start = async () => {
    if (
      !provider ||
      !voice ||
      !voiceProvidersMatch(provider, voiceProvider) ||
      !text.trim()
    ) {
      return
    }
    setBusy(true)
    try {
      await submit('tts', {
        model: props.billingModel,
        model_id: upstreamModelId(model, props.models),
        provider,
        text: text.trim(),
        voice_id: voice.voice_id,
        language_code: language.trim(),
        export_transcript: exportTranscript,
        voice_settings: provider === 'minimax' ? { speed: 1 } : {},
      })
      toast.success(
        t('Voice task queued. You can follow its status under My tasks.')
      )
      setText('')
    } catch (error) {
      await toastSpeechError(error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('Long speech and subtitles')}</CardTitle>
        <CardDescription>
          {t(
            'Long text is read in the background. You can close this page; the audio appears under My works when it is done.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <ProviderModelAndVoice
          group={props.group}
          models={props.models}
          label='Voice'
          model={model}
          setModel={setModel}
          voice={voice}
          onVoice={(value) => {
            setVoice(value)
            const actual = providerFromVoice(value)
            if (!voiceProvidersMatch(provider, actual)) setModel('')
            const voiceLanguage = languageFromVoice(
              value,
              provider ?? 'elevenlabs'
            )
            if (voiceLanguage) setLanguage(voiceLanguage)
          }}
        />
        <LanguageInput
          provider={provider}
          label='Language'
          value={language}
          maxLength={64}
          onChange={setLanguage}
        />
        <label className='space-y-1 text-sm'>
          <span>{t('Text to synthesize')}</span>
          <Textarea
            aria-label={t('Text to synthesize')}
            rows={8}
            maxLength={maxCharactersForModel(model, props.models)}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          <span className='text-muted-foreground block text-xs'>
            {t('Maximum characters for this model: {{maximum}}.', {
              maximum: maxCharactersForModel(model, props.models),
            })}
          </span>
        </label>
        <label className='flex items-center gap-2 text-sm'>
          <input
            type='checkbox'
            checked={exportTranscript}
            onChange={(event) => setExportTranscript(event.target.checked)}
          />
          {t(
            'Create subtitles alongside the audio (adds about 15% to provider credits).'
          )}
        </label>
        <Button
          disabled={
            busy ||
            !text.trim() ||
            !model ||
            !voice ||
            !voiceProvidersMatch(provider, voiceProvider)
          }
          onClick={() => void start()}
        >
          {t('Create voice task')}
        </Button>
      </CardContent>
    </Card>
  )
}

export function TranscriptionForm(props: {
  billingModel: string
  limits?: UserVoiceCapabilities['limits']
}) {
  const { t } = useTranslation()
  const submit = useOwnedTaskSubmission()
  const [file, setFile] = useState<File>()
  const [submitted, setSubmitted] = useState<{ file: File; id: string }>()
  const [language, setLanguage] = useState('zh')
  const [granularity, setGranularity] = useState('word')
  const [diarize, setDiarize] = useState(false)
  const [numSpeakers, setNumSpeakers] = useState('')
  const [additional, setAdditional] = useState(false)
  const [numbersFormat, setNumbersFormat] = useState('auto')
  const [secondaryLanguages, setSecondaryLanguages] = useState('')
  const [transcriptEdit, setTranscriptEdit] = useState('')
  const [busy, setBusy] = useState(false)
  const limit = props.limits?.upload_bytes ?? 64 * 1024 * 1024
  const previewFile = file ?? submitted?.file

  const start = async () => {
    if (!file || !language.trim() || file.size > limit) {
      return
    }
    if (additional && (!diarize || granularity === 'none')) {
      toast.error(
        t(
          'SRT subtitles require speaker separation and word or character timestamps.'
        )
      )
      return
    }
    const secondaryCodes = secondaryLanguages
      .split(/[,\s]+/)
      .filter(Boolean)
      .map((code) => code.trim().toLowerCase())
    if (secondaryCodes.some((code) => !/^[a-z]{2,3}$/.test(code))) {
      toast.error(
        t('Secondary language codes must be ISO-639-1 or ISO-639-3 codes.')
      )
      return
    }
    const form = new FormData()
    form.append('model', props.billingModel)
    form.append('model_id', 'scribe_v3')
    form.append('file', file)
    form.append('language_code', language.trim())
    form.append('timestamps_granularity', granularity)
    form.append('diarize', String(diarize))
    if (diarize && numSpeakers.trim()) {
      form.append('num_speakers', numSpeakers.trim())
    }
    if (additional) {
      form.append('additional_formats', 'srt')
    }
    if (numbersFormat !== 'auto') {
      form.append('numbers_format', numbersFormat)
    }
    for (const code of secondaryCodes) {
      form.append('secondary_language_codes', code)
    }
    if (transcriptEdit.trim()) {
      form.append('transcript_edit', transcriptEdit.trim())
    }
    setBusy(true)
    try {
      const job = await submit('stt', form)
      const id = taskId(job)
      setSubmitted(
        isCreatorStudio && additional && id ? { file, id } : undefined
      )
      toast.success(
        t('Transcription queued. Its transcript will appear in My tasks.')
      )
      setFile((current) => (current === file ? undefined : current))
    } catch (error) {
      await toastSpeechError(error)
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
            'Upload speech for transcription. The task is tied to your account; failed supplier jobs are refunded by the server.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <FilePicker
          accept='audio/*,video/*'
          file={file ?? null}
          label='Select audio or video'
          onChange={(next) => {
            setFile(next ?? undefined)
            setSubmitted(undefined)
          }}
        />
        {isCreatorStudio && previewFile ? (
          <TranscriptionPreview
            file={previewFile}
            taskId={file ? undefined : submitted?.id}
            resolveArtifactUrl={sameOriginArtifactUrl}
          />
        ) : null}
        <p className='text-muted-foreground text-xs'>
          {t('Maximum file size on this service: {{size}} MB.', {
            size: Math.floor(limit / (1024 * 1024)),
          })}
        </p>
        <div className='grid gap-3 sm:grid-cols-2'>
          <LanguageInput
            label='Spoken language'
            value={language}
            maxLength={3}
            onChange={setLanguage}
          />
          <label className='space-y-1 text-sm'>
            <span>{t('Timestamps')}</span>
            <Select
              value={granularity}
              onValueChange={(value) => value && setGranularity(value)}
            >
              <SelectTrigger className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='none' disabled={additional}>
                  {t('None')}
                </SelectItem>
                <SelectItem value='word'>{t('Word')}</SelectItem>
                <SelectItem value='character'>{t('Character')}</SelectItem>
              </SelectContent>
            </Select>
          </label>
        </div>
        <label className='flex items-center gap-2 text-sm'>
          <input
            type='checkbox'
            checked={diarize}
            disabled={additional}
            onChange={(event) => setDiarize(event.target.checked)}
          />
          {t('Separate speakers')}
        </label>
        {additional ? (
          <p className='text-muted-foreground text-xs'>
            {t(
              'SRT subtitles require speaker separation and word or character timestamps.'
            )}
          </p>
        ) : null}
        <div className='grid gap-3 sm:grid-cols-2'>
          <label className='space-y-1 text-sm'>
            <span>{t('Number format')}</span>
            <Select
              value={numbersFormat}
              onValueChange={(value) => value && setNumbersFormat(value)}
            >
              <SelectTrigger className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='auto'>{t('Upstream default')}</SelectItem>
                <SelectItem value='digits'>{t('Digits')}</SelectItem>
                <SelectItem value='words'>{t('Words')}</SelectItem>
              </SelectContent>
            </Select>
          </label>
          <label className='space-y-1 text-sm'>
            <span>{t('Secondary languages (optional)')}</span>
            <Input
              value={secondaryLanguages}
              placeholder='en, yue'
              onChange={(event) => setSecondaryLanguages(event.target.value)}
            />
            <span className='text-muted-foreground block text-xs'>
              {t('Comma-separated ISO-639-1 or ISO-639-3 codes.')}
            </span>
          </label>
        </div>
        <label className='block space-y-1 text-sm'>
          <span>{t('Transcript edit instruction (optional)')}</span>
          <Textarea
            rows={2}
            maxLength={2000}
            value={transcriptEdit}
            placeholder={t('Describe how to edit the final transcript.')}
            onChange={(event) => setTranscriptEdit(event.target.value)}
          />
        </label>
        {diarize ? (
          <label className='block space-y-1 text-sm'>
            <span>{t('Number of speakers (optional)')}</span>
            <Input
              type='number'
              inputMode='numeric'
              step={1}
              min={1}
              max={32}
              value={numSpeakers}
              onChange={(event) => setNumSpeakers(event.target.value)}
            />
          </label>
        ) : null}
        <label className='flex items-center gap-2 text-sm'>
          <input
            type='checkbox'
            checked={additional}
            onChange={(event) => {
              const enabled = event.target.checked
              setAdditional(enabled)
              if (enabled) {
                setDiarize(true)
                setGranularity((current) =>
                  current === 'none' ? 'word' : current
                )
              }
            }}
          />
          {t('Include SRT subtitles')}
        </label>
        <Button
          disabled={busy || !file || !language.trim() || file.size > limit}
          onClick={() => void start()}
        >
          {t('Transcribe')}
        </Button>
      </CardContent>
    </Card>
  )
}

export function MediaTaskForm(props: {
  kind: 'changer' | 'dubbing'
  group: string
  billingModel: string
  models: VoiceModelCapability[]
  limits?: UserVoiceCapabilities['limits']
}) {
  const { t } = useTranslation()
  const submit = useOwnedTaskSubmission()
  const [file, setFile] = useState<File>()
  const [voice, setVoice] = useState<VoiceLibraryItem>()
  const [sourceLanguage, setSourceLanguage] = useState('zh')
  const [targetLanguage, setTargetLanguage] = useState('en')
  const [provider, setProvider] = useState<'elevenlabs' | 'minimax' | 'capcut'>(
    'minimax'
  )
  const [changerModel, setChangerModel] = useState('eleven_multilingual_sts_v2')
  const [removeNoise, setRemoveNoise] = useState(false)
  const [busy, setBusy] = useState(false)
  const maxBytes =
    props.kind === 'changer'
      ? (props.limits?.changer_bytes ?? 50 * 1024 * 1024)
      : (props.limits?.upload_bytes ?? 64 * 1024 * 1024)
  const changerSeconds = props.limits?.changer_seconds ?? 300
  const providers = useMemo(
    () => availableProviders(props.models),
    [props.models]
  )
  let effectiveProvider: Provider
  if (props.kind === 'changer') {
    effectiveProvider = 'elevenlabs'
  } else if (providers.includes(provider)) {
    effectiveProvider = provider
  } else {
    effectiveProvider = providers[0] ?? provider
  }
  const providerModels = ownedModels(props.models, effectiveProvider)
  const voiceLibraryModel =
    props.kind === 'changer'
      ? (ownedModels(props.models, 'elevenlabs')[0]?.value ?? '')
      : (providerModels[0]?.value ?? '')
  const voiceProvider = voice && providerFromVoice(voice)
  const submitLabel =
    props.kind === 'changer' ? t('Convert voice') : t('Start dubbing')

  useEffect(() => {
    if (
      props.kind === 'dubbing' &&
      providers.length &&
      !providers.includes(provider)
    ) {
      setProvider(providers[0])
      setVoice(undefined)
    }
  }, [props.kind, provider, providers])

  const start = async () => {
    if (
      !file ||
      !voice ||
      !voiceProvidersMatch(effectiveProvider, voiceProvider) ||
      !voiceLibraryModel ||
      file.size > maxBytes
    ) {
      return
    }
    const form = new FormData()
    form.append('model', props.billingModel)
    form.append(props.kind === 'changer' ? 'audio' : 'file', file)
    form.append('voice_id', voice.voice_id)
    if (props.kind === 'changer') {
      form.append('model_id', changerModel)
      form.append('remove_background_noise', String(removeNoise))
    } else {
      form.append('source_language', sourceLanguage.trim())
      form.append('target_language', targetLanguage.trim())
      form.append('provider', effectiveProvider)
    }
    setBusy(true)
    try {
      await submit(props.kind, form)
      toast.success(
        props.kind === 'changer'
          ? t('Voice conversion queued.')
          : t('Dubbing queued.')
      )
      setFile(undefined)
    } catch (error) {
      await toastSpeechError(error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          {props.kind === 'changer' ? t('Voice changer') : t('AI dubbing')}
        </CardTitle>
        <CardDescription>
          {props.kind === 'changer'
            ? t(
                'The source must be audio and at most five minutes. The supplier only accepts ElevenLabs target voices.'
              )
            : t(
                'Translate and re-voice an audio or video file. Source and target language must be explicit.'
              )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <FilePicker
          accept={props.kind === 'changer' ? 'audio/*' : 'audio/*,video/*'}
          file={file ?? null}
          label={
            props.kind === 'changer' ? 'Select audio' : 'Select audio or video'
          }
          onChange={(next) => setFile(next ?? undefined)}
        />
        <p className='text-muted-foreground text-xs'>
          {t('Maximum file size on this service: {{size}} MB.', {
            size: Math.floor(maxBytes / (1024 * 1024)),
          })}
          {props.kind === 'changer'
            ? ` ${t('Duration limit: {{minutes}} minutes.', { minutes: Math.floor(changerSeconds / 60) })}`
            : ''}
        </p>
        {props.kind === 'dubbing' && props.limits?.media_seconds ? (
          <p className='text-muted-foreground text-xs'>
            {t(
              'Maximum media duration: {{minutes}} minutes. The server verifies duration before billing.',
              {
                minutes: Math.floor(props.limits.media_seconds / 60),
              }
            )}
          </p>
        ) : null}
        {props.kind === 'dubbing' ? (
          <div className='grid gap-3 sm:grid-cols-3'>
            <LanguageInput
              label='Original language'
              value={sourceLanguage}
              maxLength={3}
              onChange={setSourceLanguage}
            />
            <LanguageInput
              label='Dub into'
              value={targetLanguage}
              maxLength={3}
              onChange={setTargetLanguage}
            />
            <label className='space-y-1 text-sm'>
              <span>{t('Speech engine')}</span>
              <Select
                value={effectiveProvider}
                onValueChange={(value) => {
                  if (value) {
                    setProvider(value as typeof provider)
                    setVoice(undefined)
                  }
                }}
              >
                <SelectTrigger className='w-full'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {providers.map((item) => (
                    <SelectItem value={item} key={item}>
                      {t(item)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>
        ) : null}
        {props.kind === 'changer' ? (
          <label className='space-y-1 text-sm'>
            <span>{t('Voice conversion model')}</span>
            <Select
              value={changerModel}
              onValueChange={(value) => value && setChangerModel(value)}
            >
              <SelectTrigger className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='eleven_multilingual_sts_v2'>
                  eleven_multilingual_sts_v2
                </SelectItem>
                <SelectItem value='eleven_english_sts_v2'>
                  eleven_english_sts_v2
                </SelectItem>
              </SelectContent>
            </Select>
          </label>
        ) : null}
        {!providerModels.length ? (
          <p role='status' className='text-muted-foreground text-sm'>
            {t('No enabled speech models are available for this account.')}
          </p>
        ) : null}
        {voiceLibraryModel ? (
          <VoicePicker
            group={props.group}
            model={voiceLibraryModel}
            voice={voice}
            provider={effectiveProvider}
            label='Voice library'
            onSelect={(selected) => {
              const actual = providerFromVoice(selected)
              if (!voiceProvidersMatch(effectiveProvider, actual)) {
                toast.error(
                  t('Choose a voice from the selected speech engine.')
                )
                return
              }
              setVoice(selected)
            }}
          />
        ) : null}
        {props.kind === 'changer' ? (
          <label className='flex items-center gap-2 text-sm'>
            <input
              type='checkbox'
              checked={removeNoise}
              onChange={(event) => setRemoveNoise(event.target.checked)}
            />
            {t('Remove background noise')}
          </label>
        ) : null}
        <Button
          disabled={
            busy ||
            !file ||
            !voice ||
            !voiceLibraryModel ||
            !voiceProvidersMatch(effectiveProvider, voiceProvider) ||
            file.size > maxBytes ||
            (props.kind === 'dubbing' &&
              (!sourceLanguage.trim() ||
                !targetLanguage.trim() ||
                !providers.includes(effectiveProvider)))
          }
          onClick={() => void start()}
        >
          {busy ? t('Submitting…') : submitLabel}
        </Button>
      </CardContent>
    </Card>
  )
}

interface DialogueLine {
  key: string
  speaker: string
  text: string
}

/**
 * Split a script into renderable turns. A line without a `Name:` prefix keeps
 * the previous speaker, matching how the server groups the script.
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

export function DialogueForm(props: {
  group: string
  billingModel: string
  models: VoiceModelCapability[]
}) {
  const { t } = useTranslation()
  const submit = useOwnedTaskSubmission()
  const models = ownedModels(props.models)
  const providers = availableProviders(props.models)
  const [script, setScript] = useState('')
  const [pause, setPause] = useState('0')
  const [speakerConfigs, setSpeakerConfigs] = useState<
    Record<
      string,
      {
        provider: Provider
        model_id: string
        voice_id: string
        language_code: string
        voice_settings?: Record<string, unknown>
      }
    >
  >({})
  const [busy, setBusy] = useState(false)
  const dialogue = useMemo(() => {
    const names = new Set<string>()
    const counts: Record<string, number> = {}
    let active = ''
    for (const line of script.split(/\r?\n/)) {
      const turn = line.match(/^([^:\r\n]+):[ \t]*(.*)$/)
      if (turn) {
        active = turn[1]
        names.add(active)
        counts[active] = (counts[active] ?? 0) + [...turn[2]].length
      } else if (active) {
        counts[active] = (counts[active] ?? 0) + [...line].length
      }
    }
    return { names: [...names], counts }
  }, [script])
  const speakers = dialogue.names
  const lines = useMemo(() => parseDialogueLines(script), [script])
  const previewCache = useRef(new Map<string, string>())
  const [previewing, setPreviewing] = useState<number | null>(null)
  const [playback, setPlayback] = useState<{
    seq: number
    index: number
    url: string
  } | null>(null)

  useEffect(
    () => () => {
      for (const url of previewCache.current.values()) URL.revokeObjectURL(url)
      previewCache.current.clear()
    },
    []
  )

  const speakerConfig = (name: string) => {
    const saved = speakerConfigs[name]
    const provider = saved?.provider ?? providers[0] ?? 'elevenlabs'
    const choices = ownedModels(props.models, provider)
    const modelId = choices.some((choice) => choice.value === saved?.model_id)
      ? (saved?.model_id ?? '')
      : (choices[0]?.value ?? '')
    return {
      provider,
      model_id: modelId,
      voice_id: saved?.voice_id ?? '',
      language_code:
        saved?.language_code ??
        (provider === 'minimax' ? 'Chinese (Mandarin)' : 'zh'),
      voice_settings: saved?.voice_settings,
    }
  }

  /**
   * Audition one line with the speaker's own model and voice. Official voices
   * honour audio tags here, so a `[whispers]` line sounds the way it will in
   * the final render. Results are cached per line: replaying an unchanged line
   * costs nothing.
   */
  const previewLine = async (line: DialogueLine, index: number) => {
    const config = speakerConfig(line.speaker)
    if (!config.model_id || !config.voice_id) {
      toast.error(t('Choose a model and voice for this speaker first.'))
      return
    }
    // The speech endpoint takes the public model name (the same one the
    // playground sends); the async job API is what wants the upstream id.
    const model = config.model_id
    const cacheKey = [
      model,
      config.voice_id,
      config.language_code,
      line.text,
    ].join('|')
    const cached = previewCache.current.get(cacheKey)
    if (cached) {
      setPlayback((previous) => ({
        seq: (previous?.seq ?? 0) + 1,
        index,
        url: cached,
      }))
      return
    }
    setPreviewing(index)
    try {
      const blob = await synthesizeSpeech(
        model,
        line.text,
        config.voice_id,
        undefined,
        config.language_code,
        config.provider,
        props.group
      )
      const url = URL.createObjectURL(blob)
      previewCache.current.set(cacheKey, url)
      setPlayback((previous) => ({
        seq: (previous?.seq ?? 0) + 1,
        index,
        url,
      }))
    } catch (error) {
      await toastSpeechError(error)
    } finally {
      setPreviewing(null)
    }
  }

  const submitDialogue = async () => {
    if (!models.length) {
      toast.error(t('No enabled speech models are available for this account.'))
      return
    }
    if (speakers.length < 2) {
      toast.error(t('A dialogue needs at least two speakers.'))
      return
    }
    if (speakers.length > 32) {
      toast.error(t('A dialogue can include at most 32 speakers.'))
      return
    }
    const invalidSpeaker = speakers.find((name) => {
      const config = speakerConfig(name)
      return (
        !config.model_id ||
        !config.voice_id ||
        dialogue.counts[name] >
          maxCharactersForModel(config.model_id, props.models)
      )
    })
    if (invalidSpeaker) {
      toast.error(t('Choose an available model and voice for every speaker.'))
      return
    }
    const pauseSeconds = Number(pause)
    if (
      !Number.isFinite(pauseSeconds) ||
      pauseSeconds < 0 ||
      pauseSeconds > 3
    ) {
      toast.error(t('Pause between turns must be between 0 and 3 seconds.'))
      return
    }
    const speakerPayload = Object.fromEntries(
      speakers.map((name) => [name, speakerConfig(name)])
    )
    setBusy(true)
    try {
      await submit('dialogue', {
        model: props.billingModel,
        text: script,
        speakers: Object.fromEntries(
          Object.entries(speakerPayload).map(([name, config]) => [
            name,
            {
              ...config,
              model_id: upstreamModelId(config.model_id, props.models),
            },
          ])
        ),
        pause_between_turns: pauseSeconds,
      })
      toast.success(t('Dialogue queued. You can follow it under My tasks.'))
      setScript('')
    } catch (error) {
      await toastSpeechError(error)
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
            'One line per turn: the name, a colon, then the line. After you type, a box appears for each name so you can give them a voice.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <Textarea
          rows={8}
          maxLength={100_000}
          aria-label={t('Multi-speaker dialogue')}
          placeholder={t('Dialogue example placeholder')}
          value={script}
          onChange={(event) => setScript(event.target.value)}
        />
        <label className='block max-w-xs space-y-1 text-sm'>
          <span>{t('Pause between turns (0 to 3 seconds)')}</span>
          <Input
            type='number'
            min={0}
            max={3}
            step={0.1}
            value={pause}
            onChange={(event) => setPause(event.target.value)}
          />
        </label>
        {lines.length > 0 ? (
          <Card className='space-y-2 p-3'>
            <div className='flex flex-wrap items-center justify-between gap-2'>
              <CardTitle className='text-sm'>
                {t('Audition line by line')}
              </CardTitle>
              <span className='text-muted-foreground text-xs'>
                {t('Each audition is billed as one speech request.')}
              </span>
            </div>
            <div className='max-h-56 space-y-1 overflow-y-auto'>
              {lines.map((line, index) => (
                <div
                  className='flex items-center gap-2 rounded-md border px-2 py-1.5 text-sm'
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
                    disabled={previewing !== null}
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
            {playback ? (
              <audio
                key={playback.seq}
                autoPlay
                controls
                className='h-8 w-full'
                src={playback.url}
              />
            ) : null}
          </Card>
        ) : null}
        {speakers.map((name) => {
          const current = speakerConfig(name)
          const speakerModels = ownedModels(props.models, current.provider)
          const characterLimit = maxCharactersForModel(
            current.model_id,
            props.models
          )
          const overLimit = dialogue.counts[name] > characterLimit
          return (
            <Card key={name} className='space-y-3 p-3'>
              <CardTitle className='text-sm'>{name}</CardTitle>
              <p
                className={
                  overLimit
                    ? 'text-destructive text-xs'
                    : 'text-muted-foreground text-xs'
                }
              >
                {t('Characters: {{count}} / {{maximum}}', {
                  count: dialogue.counts[name],
                  maximum: characterLimit,
                })}
              </p>
              <div className='grid gap-3 sm:grid-cols-3'>
                <label className='space-y-1 text-sm'>
                  <span>{t('Speech engine')}</span>
                  <Select
                    value={current.provider}
                    onValueChange={(value) => {
                      if (!value) return
                      const provider = value as Provider
                      const modelId =
                        ownedModels(props.models, provider)[0]?.value ?? ''
                      setSpeakerConfigs((previous) => ({
                        ...previous,
                        [name]: {
                          ...current,
                          provider,
                          model_id: modelId,
                          voice_id: '',
                          language_code:
                            provider === 'minimax'
                              ? 'Chinese (Mandarin)'
                              : 'zh',
                        },
                      }))
                    }}
                  >
                    <SelectTrigger className='w-full'>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {providers.map((provider) => (
                        <SelectItem key={provider} value={provider}>
                          {t(provider)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                <ProviderModelPicker
                  models={speakerModels}
                  value={current.model_id}
                  onChange={(model_id) =>
                    setSpeakerConfigs((previous) => ({
                      ...previous,
                      [name]: { ...current, model_id, voice_id: '' },
                    }))
                  }
                  label='Model'
                />
                <div className='min-w-0 space-y-1'>
                  <span className='text-sm'>{t('Voice')}</span>
                  <VoicePicker
                    group={props.group}
                    model={current.model_id}
                    voice={
                      current.voice_id
                        ? {
                            voice_id: current.voice_id,
                            name: current.voice_id,
                            provider: current.provider,
                          }
                        : undefined
                    }
                    provider={current.provider}
                    label='Choose voice'
                    onSelect={(voice) => {
                      const provider = providerFromVoice(voice)
                      if (
                        !provider ||
                        !voiceProvidersMatch(current.provider, provider)
                      ) {
                        toast.error(
                          t(
                            'Choose a voice matching the selected speech engine.'
                          )
                        )
                        return
                      }
                      setSpeakerConfigs((previous) => ({
                        ...previous,
                        [name]: {
                          ...current,
                          voice_id: voice.voice_id,
                          language_code:
                            languageFromVoice(voice, provider) ??
                            current.language_code,
                        },
                      }))
                    }}
                  />
                </div>
                <LanguageInput
                  provider={current.provider}
                  label='Language'
                  value={current.language_code}
                  onChange={(language_code) =>
                    setSpeakerConfigs((previous) => ({
                      ...previous,
                      [name]: { ...current, language_code },
                    }))
                  }
                />
              </div>
            </Card>
          )
        })}
        {!providers.length ? (
          <p role='status' className='text-muted-foreground text-sm'>
            {t('No enabled speech providers are available for this account.')}
          </p>
        ) : null}
        <Button
          disabled={
            busy ||
            speakers.length < 2 ||
            speakers.some((name) => {
              const config = speakerConfig(name)
              return (
                !config.model_id ||
                !config.voice_id ||
                !ownedModels(props.models, config.provider).some(
                  (model) => model.value === config.model_id
                ) ||
                dialogue.counts[name] >
                  maxCharactersForModel(config.model_id, props.models)
              )
            })
          }
          onClick={() => void submitDialogue()}
        >
          {t('Generate dialogue')}
        </Button>
      </CardContent>
    </Card>
  )
}

function FilePicker(props: {
  accept: string
  file: File | null
  label: string
  onChange: (file: File | null) => void
}) {
  const { t } = useTranslation()
  return (
    <label className='border-input hover:bg-accent flex cursor-pointer items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm'>
      <span className='truncate'>{props.file?.name ?? t(props.label)}</span>
      <span className='text-muted-foreground text-xs'>
        {props.file
          ? `${(props.file.size / (1 << 20)).toFixed(1)} MB`
          : t('Choose file')}
      </span>
      <input
        accept={props.accept}
        className='hidden'
        type='file'
        onChange={(event) => {
          props.onChange(event.target.files?.[0] ?? null)
          event.target.value = ''
        }}
      />
    </label>
  )
}

export function OwnedTaskList(props: {
  session: string
  actions: UserVoiceCapabilities['actions']
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [kind, setKind] = useState<UserVoiceJobKind | 'all'>('all')
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState<UserVoiceJob>()
  const [confirm, setConfirm] = useState<'delete' | 'retry'>()
  const [busy, setBusy] = useState(false)
  const query = useQuery({
    queryKey: ['my-vibi-voice-tasks', props.session, kind, page],
    queryFn: () => listUserVoiceJobs(kind, page, PAGE_SIZE),
    refetchOnWindowFocus: false,
    refetchInterval: (current) =>
      current.state.data?.tasks.some((task) =>
        ['pending', 'processing', 'unknown'].includes(
          normalizedStatus(task.status)
        )
      )
        ? 5_000
        : false,
  })
  const jobs = query.data?.tasks ?? []

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ['my-vibi-voice-tasks'] })
  const runAction = async () => {
    if (!selected || !confirm) return
    setBusy(true)
    try {
      if (confirm === 'delete') await deleteUserVoiceJob(taskId(selected))
      else await retryUserVoiceJob(selected.kind, taskId(selected))
      toast.success(
        confirm === 'delete'
          ? t('Task deleted.')
          : t('Retry submitted and charged as a new task.')
      )
      setConfirm(undefined)
      setSelected(undefined)
      await invalidate()
    } catch (error) {
      await toastSpeechError(error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className='flex flex-wrap items-start justify-between gap-2'>
          <div>
            <CardTitle>{t('My voice tasks')}</CardTitle>
            <CardDescription>
              {t(
                'Only tasks submitted on your account are shown here. Working tasks refresh automatically.'
              )}
            </CardDescription>
          </div>
          <div className='flex gap-2'>
            <Select
              value={kind}
              onValueChange={(value) => {
                if (value) {
                  setKind(value as typeof kind)
                  setPage(0)
                }
              }}
            >
              <SelectTrigger aria-label={t('Task type')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {KIND_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {t(option.label)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              variant='outline'
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              {t('Refresh')}
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className='space-y-3'>
        {query.error ? (
          <p role='alert' className='text-destructive text-sm'>
            {(query.error as Error).message}
          </p>
        ) : null}
        {query.isLoading ? (
          <p role='status' className='text-muted-foreground text-sm'>
            {t('Loading…')}
          </p>
        ) : null}
        {!query.isLoading && !query.error && jobs.length === 0 ? (
          <p className='text-muted-foreground py-6 text-sm'>
            {t('No voice tasks yet. Start a task from another tab.')}
          </p>
        ) : null}
        {jobs.length > 0 ? (
          <div className='overflow-x-auto rounded-md border'>
            <table className='w-full text-sm'>
              <thead>
                <tr className='bg-muted/50 text-muted-foreground border-b text-left'>
                  <th className='px-3 py-2'>{t('Task')}</th>
                  <th className='px-3 py-2'>{t('Status')}</th>
                  <th className='px-3 py-2'>{t('Quota')}</th>
                  <th className='px-3 py-2'>{t('Created')}</th>
                  <th className='px-3 py-2 text-right'>{t('Actions')}</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((job) => (
                  <TaskRow
                    key={taskId(job)}
                    session={props.session}
                    job={job}
                    canRetry={
                      props.actions.find((action) => action.kind === job.kind)
                        ?.can_retry === true
                    }
                    canDelete={
                      props.actions.find((action) => action.kind === job.kind)
                        ?.can_delete === true
                    }
                    onAction={(task, action) => {
                      setSelected(task)
                      setConfirm(action)
                    }}
                  />
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        <div className='flex items-center justify-between'>
          <Button
            variant='outline'
            disabled={page === 0 || query.isFetching}
            onClick={() => setPage((value) => Math.max(0, value - 1))}
          >
            {t('Previous')}
          </Button>
          <span className='text-muted-foreground text-xs'>
            {t('Page {{number}}', { number: page + 1 })} ·{' '}
            {query.data?.total ?? 0}
          </span>
          <Button
            variant='outline'
            disabled={!query.data?.has_more || query.isFetching}
            onClick={() => setPage((value) => value + 1)}
          >
            {t('Next')}
          </Button>
        </div>
      </CardContent>
      <ConfirmDialog
        open={Boolean(confirm)}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirm(undefined)
        }}
        title={
          confirm === 'delete' ? t('Delete my task?') : t('Retry this task?')
        }
        desc={
          confirm === 'delete'
            ? t(
                'This removes the task and its files. It does not refund credits already used.'
              )
            : t('Retry submits the task again and may use credits again.')
        }
        destructive={confirm === 'delete'}
        isLoading={busy}
        confirmText={confirm === 'delete' ? t('Delete') : t('Retry')}
        handleConfirm={() => void runAction()}
      />
    </Card>
  )
}

function TaskRow(props: {
  session: string
  job: UserVoiceJob
  canRetry: boolean
  canDelete: boolean
  onAction: (task: UserVoiceJob, action: 'delete' | 'retry') => void
}) {
  const { t, i18n } = useTranslation()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const id = taskId(props.job)
  const detail = useQuery({
    queryKey: ['my-vibi-voice-task', props.session, id],
    queryFn: () => getUserVoiceJob(id),
    enabled: detailsOpen,
  })
  const resolved = detail.data ?? props.job
  const state = normalizedStatus(resolved.status || props.job.status)
  const terminal = state === 'completed' || state === 'failed'
  const artifacts = useQuery({
    queryKey: ['my-vibi-task-artifacts', props.session, id],
    queryFn: () => listUserVoiceJobArtifacts(id),
    enabled: detailsOpen && state === 'completed',
  })
  const transcriptTxtArtifact = artifacts.data?.find(
    (artifact) => artifact.key.toLowerCase() === 'txt'
  )
  const transcriptTxtUrl = transcriptTxtArtifact
    ? sameOriginArtifactUrl(transcriptTxtArtifact.content_url)
    : undefined
  const taskError = resolved.error ?? props.job.error
  const rawProgress = Number(resolved.progress ?? props.job.progress ?? 0)
  const progress = Number.isFinite(rawProgress)
    ? Math.max(0, Math.min(100, rawProgress))
    : 0
  const urlResolver = (url: string) => sameOriginArtifactUrl(url)
  const timestamp = Date.parse(props.job.created_at || '')
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const date = Number.isNaN(timestamp)
    ? '—'
    : new Intl.DateTimeFormat(locale, {
        dateStyle: 'short',
        timeStyle: 'short',
      }).format(timestamp)

  return (
    <>
      <tr className='border-b last:border-0'>
        <td className='max-w-72 px-3 py-2'>
          <span className='block truncate font-medium'>
            {t(props.job.kind)} · {props.job.model ?? t('Voice task')}
          </span>
          <span className='text-muted-foreground text-xs'>{id}</span>
        </td>
        <td className='min-w-32 px-3 py-2'>
          <span
            className={`inline-flex rounded-md px-2 py-1 text-xs ${statusStyle(state)}`}
          >
            {t(state)}
          </span>
          {state === 'queued' || state === 'processing' ? (
            <div className='mt-2 flex max-w-40 items-center gap-2'>
              <Progress
                aria-label={t('Task progress')}
                value={progress}
                className='flex-1'
              />
              <span className='text-muted-foreground text-xs tabular-nums'>
                {progress}%
              </span>
            </div>
          ) : null}
          {taskError ? (
            <p
              className='text-destructive mt-1 max-w-52 truncate text-xs'
              title={taskError}
            >
              {taskError}
            </p>
          ) : null}
        </td>
        <td className='px-3 py-2'>{props.job.quota ?? '—'}</td>
        <td className='px-3 py-2 whitespace-nowrap'>{date}</td>
        <td className='px-3 py-2'>
          <div className='flex flex-wrap justify-end gap-1'>
            <Button
              size='sm'
              variant='outline'
              onClick={() => setDetailsOpen((value) => !value)}
            >
              {detailsOpen ? t('Hide details') : t('Details')}
            </Button>
            <Button
              size='sm'
              variant='outline'
              disabled={!terminal || !props.canRetry}
              onClick={() => props.onAction(props.job, 'retry')}
            >
              {t('Retry')}
            </Button>
            <Button
              size='sm'
              variant='ghost'
              disabled={!terminal || !props.canDelete}
              onClick={() => props.onAction(props.job, 'delete')}
            >
              {t('Delete')}
            </Button>
          </div>
        </td>
      </tr>
      {detailsOpen ? (
        <tr className='bg-muted/20 border-b last:border-0'>
          <td colSpan={5} className='space-y-3 px-4 py-3'>
            {detail.isFetching ? (
              <p role='status' className='text-muted-foreground text-sm'>
                {t('Loading task details…')}
              </p>
            ) : null}
            {detail.error ? (
              <p role='alert' className='text-destructive text-sm'>
                {(detail.error as Error).message}
              </p>
            ) : null}
            {taskError ? (
              <div>
                <p className='font-medium'>{t('Failure reason')}</p>
                <p className='text-destructive text-sm whitespace-pre-wrap'>
                  {taskError}
                </p>
              </div>
            ) : null}
            {resolved.result?.file_name ||
            resolved.result?.source_language ||
            resolved.result?.target_language ? (
              <p className='text-muted-foreground text-sm'>
                {resolved.result.file_name
                  ? `${t('File')}: ${resolved.result.file_name}`
                  : null}
                {resolved.result.source_language
                  ? ` · ${t('Source language')}: ${resolved.result.source_language}`
                  : null}
                {resolved.result.target_language
                  ? ` · ${t('Target language')}: ${resolved.result.target_language}`
                  : null}
              </p>
            ) : null}
            {resolved.result?.text ? (
              <div className='space-y-2'>
                <div className='flex items-center justify-between gap-2'>
                  <p className='font-medium'>{t('Transcript')}</p>
                  <CopyButton
                    value={resolved.result.text}
                    size='sm'
                    variant='outline'
                  >
                    {t('Copy text')}
                  </CopyButton>
                </div>
                <pre className='bg-background max-h-72 overflow-auto rounded-md border p-3 text-sm whitespace-pre-wrap'>
                  {resolved.result.text}
                </pre>
                {resolved.result.text_truncated ? (
                  <Alert>
                    <AlertDescription>
                      {transcriptTxtUrl ? (
                        <a href={transcriptTxtUrl} download>
                          {t(
                            'The transcript is shortened here. Download TXT for the full transcript.'
                          )}
                        </a>
                      ) : (
                        t(
                          'The transcript is shortened here. Download TXT for the full transcript.'
                        )
                      )}
                    </AlertDescription>
                  </Alert>
                ) : null}
              </div>
            ) : null}
            {state === 'completed' ? (
              <div className='space-y-2'>
                <p className='font-medium'>{t('Files')}</p>
                {artifacts.isFetching ? (
                  <p role='status' className='text-muted-foreground text-sm'>
                    {t('Loading files…')}
                  </p>
                ) : null}
                {artifacts.error ? (
                  <p role='alert' className='text-destructive text-sm'>
                    {(artifacts.error as Error).message}
                  </p>
                ) : null}
                {!artifacts.isFetching &&
                !artifacts.error &&
                artifacts.data?.length === 0 ? (
                  <p className='text-muted-foreground text-sm'>
                    {t('No downloadable files are available.')}
                  </p>
                ) : null}
                {(artifacts.data ?? []).map((artifact) => (
                  <ArtifactItem
                    key={artifact.key}
                    item={artifact}
                    resolver={urlResolver}
                  />
                ))}
              </div>
            ) : null}
          </td>
        </tr>
      ) : null}
    </>
  )
}

function ArtifactItem(props: {
  item: UserVoiceArtifact
  resolver: (url: string) => string | undefined
}) {
  const { t } = useTranslation()
  const url = props.resolver(props.item.content_url)
  if (!url) {
    return (
      <p role='alert' className='text-destructive'>
        {t('This task file is unavailable.')}
      </p>
    )
  }
  const artifactIdentity = `${props.item.key} ${props.item.type} ${props.item.mime_type ?? ''}`
  const isAudio =
    props.item.type === 'audio' || props.item.mime_type?.startsWith('audio/')
  const isSubtitle = /subtitle|subrip|\.srt\b/i.test(artifactIdentity)
  let label = 'Download {{type}}'
  if (isSubtitle) {
    label = 'Download subtitles'
  } else if (isAudio) {
    label = 'Download audio'
  }
  return (
    <div className='space-y-1'>
      {isAudio ? (
        <audio controls preload='none' className='max-w-64' src={url} />
      ) : null}
      <a className='text-primary underline' href={url} download>
        {t(label, { type: props.item.type })}
      </a>
    </div>
  )
}
