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
import { useNavigate } from '@tanstack/react-router'
import {
  ArrowLeft,
  Check,
  FileAudio,
  LockKeyhole,
  Mic,
  ShieldCheck,
  VolumeX,
  Waves,
  Zap,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { CreatorAudioPlayer } from '@/components/elevenlabs/creator-audio-player'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import {
  cloneOfficialVoice,
  getOfficialCloneQuota,
  getUserGroups,
  synthesizeSpeech,
} from '@/features/playground/api'
import { useSpeechGroups } from '@/features/playground/hooks/use-speech-groups'
import {
  isOfficialVoiceModel,
  OFFICIAL_VOICE_GROUP,
} from '@/features/playground/lib/voice/voice-model-options'
import { isCreatorStudio } from '@/lib/creator-studio'
import { handleServerError } from '@/lib/handle-server-error'
import { ROLE } from '@/lib/roles'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'

import {
  CloneDetailsPanel,
  type CloneQuotaLeft,
} from './components/details-panel'
import { CloneResultPanel } from './components/result-panel'
import { CloneSamplePanel } from './components/sample-panel'
import { CloneSubmitPanel } from './components/submit-panel'
import { CLONE_PREVIEW_TEXT, SAMPLE_LIMITS } from './constants'
import {
  computePeaks,
  formatBytes,
  formatDuration,
  readAudioDuration,
} from './lib/audio'

export function CloneVoicePage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  // The server exempts admins from the per-user clone count and the 30-day
  // operation limit, so the page must not block them on those two numbers.
  const user = useAuthStore((state) => state.auth.user)
  const isAdmin = Boolean(user?.role && user.role >= ROLE.ADMIN)

  const [file, setFile] = useState<File | null>(null)
  const [sampleUrl, setSampleUrl] = useState('')
  const [sampleDuration, setSampleDuration] = useState(0)
  const [peaks, setPeaks] = useState<number[]>([])
  const [sampleError, setSampleError] = useState('')
  const [sampleWarning, setSampleWarning] = useState('')
  const [checkingSample, setCheckingSample] = useState(false)

  const [editingDetails, setEditingDetails] = useState(false)
  const [name, setName] = useState('')
  const [language, setLanguage] = useState('Chinese')
  const [gender, setGender] = useState('Female')
  const [accent, setAccent] = useState('none')
  const [visibility, setVisibility] = useState<'public' | 'private'>('private')
  const [confirmPublic, setConfirmPublic] = useState(false)
  const [rightsConfirmed, setRightsConfirmed] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const [result, setResult] = useState<{ id: string; name: string } | null>(
    null
  )
  const [previewUrl, setPreviewUrl] = useState('')
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const stepHeading = useRef<HTMLHeadingElement>(null)

  const groupsQuery = useQuery({
    queryKey: ['user-groups'],
    queryFn: getUserGroups,
    staleTime: 5 * 60_000,
  })
  const speech = useSpeechGroups(groupsQuery.data ?? [])
  const officialGroup = speech.groups.find(
    (item) => item.value === OFFICIAL_VOICE_GROUP
  )
  const group = OFFICIAL_VOICE_GROUP
  const models = speech.modelsByGroup[group] ?? []
  const model =
    models.find((item) => item.value === 'eleven-v4')?.value ??
    models.find((item) => isOfficialVoiceModel(item.value))?.value ??
    models[0]?.value ??
    ''

  const quotaQuery = useQuery({
    queryKey: ['official-clone-quota', model, group],
    queryFn: () => getOfficialCloneQuota(model, group),
    enabled: Boolean(model && officialGroup),
    staleTime: 30_000,
    retry: 1,
  })
  const quota: CloneQuotaLeft | null = quotaQuery.data
    ? {
        slots:
          quotaQuery.data.account.slot_limit < 0
            ? null
            : Math.max(
                0,
                quotaQuery.data.account.slot_limit -
                  quotaQuery.data.account.slots_used
              ),
        edits:
          quotaQuery.data.account.edit_limit < 0
            ? null
            : Math.max(
                0,
                quotaQuery.data.account.edit_limit -
                  quotaQuery.data.account.edits_used
              ),
        clones: Math.max(
          0,
          quotaQuery.data.user.max_clones - quotaQuery.data.user.clones
        ),
        ops: Math.max(
          0,
          quotaQuery.data.user.max_ops - quotaQuery.data.user.ops_30d
        ),
      }
    : null

  let blocked = ''
  if (groupsQuery.isLoading || speech.isLoading) {
    blocked = t('Checking the official slots…')
  } else if (!officialGroup) {
    blocked = t(
      'Your account is not in the 语音-官方 group. Open the studio to switch groups before cloning.'
    )
  } else if (!model) {
    blocked = t('Official cloning is unavailable right now. Try again later.')
  } else if (quotaQuery.isLoading) {
    blocked = t('Checking the official slots…')
  } else if (quotaQuery.error) {
    blocked = t(
      'The official slots could not be read right now. Wait a minute and reload this page.'
    )
  } else if (quota?.edits === 0) {
    blocked = t(
      'This month’s official clone edits are used up. Try again after the quota resets.'
    )
  } else if (!isAdmin && quota?.clones === 0) {
    blocked = t(
      'You already have the maximum number of official voices. Put one away or delete it first.'
    )
  } else if (!isAdmin && quota?.ops === 0) {
    blocked = t(
      'Official voices can be created or enabled only a limited number of times in 30 days.'
    )
  } else if (quota?.slots === 0) {
    blocked = t(
      'The shared official voice slots are full. Put one away or delete a voice first.'
    )
  }

  const canSubmit = Boolean(
    file && name.trim() && !blocked && (!isCreatorStudio || rightsConfirmed)
  )
  const formStep = editingDetails ? 1 : 0
  const creatorStep = result ? 2 : formStep

  useEffect(() => {
    stepHeading.current?.focus()
  }, [creatorStep])

  useEffect(() => {
    return () => {
      if (sampleUrl) URL.revokeObjectURL(sampleUrl)
    }
  }, [sampleUrl])
  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    }
  }, [previewUrl])

  const handleSample = async (next: File) => {
    if (next.size > SAMPLE_LIMITS.maxBytes) {
      setSampleError(
        t('This recording is {{size}}. The limit is 20 MB.', {
          size: formatBytes(next.size),
        })
      )
      return
    }
    const seconds = await readAudioDuration(next)
    if (!seconds) {
      setSampleError(
        t('Could not read this file. Try an MP3, WAV or M4A recording.')
      )
      return
    }
    if (seconds < SAMPLE_LIMITS.minSeconds) {
      setSampleError(
        t(
          'This recording is only {{length}}. A clone needs at least 10 seconds.',
          {
            length: formatDuration(seconds),
          }
        )
      )
      return
    }
    const nextPeaks = await computePeaks(next)
    setFile(next)
    setRightsConfirmed(false)
    setSampleUrl(URL.createObjectURL(next))
    setSampleDuration(seconds)
    setPeaks(nextPeaks)
    setSampleError('')
    if (seconds > SAMPLE_LIMITS.maxSeconds) {
      setSampleWarning(
        t(
          'That is {{length}} long. Anything over 3 minutes can make the clone worse.',
          { length: formatDuration(seconds) }
        )
      )
    } else if (seconds < SAMPLE_LIMITS.recommendedSeconds) {
      setSampleWarning(
        t(
          '{{length}} works, but 30 seconds or more sounds much closer to the original.',
          { length: formatDuration(seconds) }
        )
      )
    } else {
      setSampleWarning('')
    }
  }

  const clearSample = () => {
    setFile(null)
    setRightsConfirmed(false)
    setSampleUrl('')
    setSampleDuration(0)
    setPeaks([])
    setSampleError('')
    setSampleWarning('')
  }

  const loadPreview = async (voiceId: string) => {
    setPreviewLoading(true)
    setPreviewError('')
    try {
      const text = CLONE_PREVIEW_TEXT[language] ?? CLONE_PREVIEW_TEXT.English
      const blob = await synthesizeSpeech(
        model,
        text,
        voiceId,
        undefined,
        language,
        undefined,
        group
      )
      if (!blob.type.startsWith('audio/')) {
        const message = await blob.text().catch(() => '')
        throw new Error(
          message.slice(0, 200) || t('The preview could not be generated.')
        )
      }
      setPreviewUrl(URL.createObjectURL(blob))
    } catch (error) {
      setPreviewError(
        error instanceof Error
          ? error.message
          : t('The preview could not be generated.')
      )
    } finally {
      setPreviewLoading(false)
    }
  }

  const submit = async () => {
    if (!file || !canSubmit || submitting || !model) return
    const form = new FormData()
    form.append('file', file)
    form.append('name', name.trim())
    form.append('visibility', visibility)
    form.append('language_tag', language)
    form.append('gender', gender)
    if (accent !== 'none') form.append('accent', accent)
    if (visibility === 'public') form.append('consent', 'true')
    setSubmitting(true)
    try {
      const { id } = await cloneOfficialVoice(model, group, form)
      if (!id) throw new Error(t('Could not create the clone. Try again.'))
      setResult({ id, name: name.trim() })
      if (!isCreatorStudio) void loadPreview(id)
    } catch (error) {
      handleServerError(error, t('Could not create the clone. Try again.'))
    } finally {
      setSubmitting(false)
    }
  }

  const reset = () => {
    setResult(null)
    setPreviewUrl('')
    setPreviewError('')
    clearSample()
    setName('')
    if (isCreatorStudio) {
      setVisibility('private')
      setEditingDetails(false)
    }
  }

  const backButton = (
    <Button
      type='button'
      variant={isCreatorStudio ? 'outline' : 'ghost'}
      size='sm'
      className={isCreatorStudio ? 'min-h-9' : undefined}
      onClick={() =>
        void navigate({
          to: isCreatorStudio ? '/voice-studio/create' : '/voice-studio',
        })
      }
    >
      <ArrowLeft className='size-4' aria-hidden='true' />
      {isCreatorStudio ? t('Create voice') : t('Back to the studio')}
    </Button>
  )

  const samplePanel = (
    <CloneSamplePanel
      file={file}
      url={sampleUrl}
      duration={sampleDuration}
      peaks={peaks}
      error={sampleError}
      warning={sampleWarning}
      disabled={submitting || checkingSample}
      onSelect={(next) => {
        if (!isCreatorStudio) {
          void handleSample(next)
          return
        }
        setCheckingSample(true)
        void handleSample(next).finally(() => setCheckingSample(false))
      }}
      onClear={clearSample}
      onNext={isCreatorStudio ? () => setEditingDetails(true) : undefined}
    />
  )
  const detailsPanel = (
    <CloneDetailsPanel
      wizard={isCreatorStudio}
      name={name}
      onNameChange={setName}
      language={language}
      onLanguageChange={setLanguage}
      gender={gender}
      onGenderChange={setGender}
      accent={accent}
      onAccentChange={setAccent}
      visibility={visibility}
      onVisibilityChange={(next) => {
        if (next === 'public') {
          setConfirmPublic(true)
          return
        }
        setVisibility('private')
      }}
    />
  )
  const submitPanel = (
    <CloneSubmitPanel
      quota={quota}
      isAdmin={isAdmin}
      blocked={blocked}
      submitting={submitting}
      canSubmit={canSubmit}
      rightsConfirmed={isCreatorStudio ? rightsConfirmed : undefined}
      onRightsConfirmedChange={setRightsConfirmed}
      onBack={isCreatorStudio ? () => setEditingDetails(false) : undefined}
      onSubmit={() => void submit()}
    />
  )
  const resultPanel = result && (
    <CloneResultPanel
      name={result.name}
      voiceId={result.id}
      previewUrl={previewUrl}
      previewLoading={previewLoading}
      previewError={previewError}
      onRetryPreview={() => void loadPreview(result.id)}
      onCreateAnother={reset}
    />
  )
  const publicConfirmation = (
    <ConfirmDialog
      open={confirmPublic}
      onOpenChange={setConfirmPublic}
      title={t('Let everyone on this site use this voice?')}
      desc={t(
        "Please confirm this is your own voice, or that you have the voice owner's permission. Using someone else's voice may get your account banned."
      )}
      confirmText={t('I confirm')}
      handleConfirm={() => {
        setVisibility('public')
        if (isCreatorStudio) setRightsConfirmed(true)
        setConfirmPublic(false)
        toast.success(t('This voice will be public after it is created.'))
      }}
    />
  )

  if (isCreatorStudio) {
    const steps = [t('Audio sample'), t('Voice settings'), t('Done')]
    const tips = [
      {
        icon: VolumeX,
        text: t('One speaker, no background music, no reverb.'),
      },
      {
        icon: Mic,
        text: t(
          'Aim for 1–2 minutes of natural speech in the tone you want to hear back.'
        ),
      },
      {
        icon: FileAudio,
        text: t(
          'MP3 at 128 kbps or higher is fine; WAV does not improve the clone.'
        ),
      },
    ]

    let quotaMeter = null
    if (quotaQuery.data) {
      const fishAccountLimits =
        quotaQuery.data.account.slot_limit < 0 ||
        quotaQuery.data.account.edit_limit < 0
      const used = isAdmin
        ? quotaQuery.data.account.edits_used
        : quotaQuery.data.user.clones
      const limit = isAdmin
        ? quotaQuery.data.account.edit_limit
        : quotaQuery.data.user.max_clones
      let label = ''
      let progressValue: number | null = null
      if (fishAccountLimits && isAdmin) {
        label = t(
          'Fish does not publish fixed account slot or monthly edit limits. Your personal voice and 30-day operation limits still apply.'
        )
      } else {
        label = isAdmin
          ? t('Clone budget left: {{left}}', { left: quota?.edits ?? 0 })
          : t('Official voices left: {{left}}', { left: quota?.clones ?? 0 })
        progressValue = limit > 0 ? Math.min(100, (used / limit) * 100) : 0
      }
      quotaMeter = (
        <div className='bg-card flex min-w-0 items-center gap-2.5 rounded-full border py-1.5 ps-2.5 pe-3.5 text-xs font-medium shadow-xs'>
          <Zap
            className='text-muted-foreground size-3.5 shrink-0'
            aria-hidden='true'
          />
          <span className='truncate'>{label}</span>
          {progressValue !== null ? (
            <Progress
              aria-hidden='true'
              className='hidden w-14 sm:flex'
              value={progressValue}
            />
          ) : null}
        </div>
      )
    }

    return (
      <div className='min-h-0 flex-1 scroll-pb-20 overflow-y-auto overscroll-y-contain'>
        <div className='@container/clone mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 sm:py-8'>
          <header className='mb-7 space-y-6 sm:mb-9'>
            <div className='flex items-center justify-between gap-3'>
              {backButton}
              {quotaMeter}
            </div>
            <div className='anx-rise max-w-2xl space-y-2.5'>
              <h1 className='text-2xl font-semibold tracking-tight text-balance sm:text-3xl'>
                {t('Instant Voice Cloning')}
              </h1>
              <p className='text-muted-foreground text-sm leading-relaxed sm:text-base'>
                {t(
                  'Upload or record a minute or two of clean speech. The recording is cloned exactly as it is, with no automatic clean-up.'
                )}
              </p>
            </div>
            <ol
              aria-label={t('Clone a voice')}
              className='flex items-center gap-2 sm:gap-3'
            >
              {steps.map((step, index) => (
                <li
                  key={step}
                  aria-current={index === creatorStep ? 'step' : undefined}
                  className={cn(
                    'flex min-w-0 items-center gap-2 text-xs transition-colors sm:gap-2.5 sm:text-sm',
                    index < steps.length - 1 && 'flex-1',
                    index === creatorStep
                      ? 'text-foreground'
                      : 'text-muted-foreground'
                  )}
                >
                  <span
                    className={cn(
                      'grid size-6 shrink-0 place-items-center rounded-full border text-[11px] font-semibold tabular-nums',
                      index < creatorStep &&
                        'border-emerald-600/20 bg-emerald-600/10 text-emerald-700 dark:text-emerald-400',
                      index === creatorStep &&
                        'border-foreground bg-foreground text-background'
                    )}
                    aria-hidden='true'
                  >
                    {index < creatorStep ? (
                      <Check className='size-3.5' />
                    ) : (
                      index + 1
                    )}
                  </span>
                  <span className='truncate font-medium'>{step}</span>
                  {index < steps.length - 1 ? (
                    <span
                      aria-hidden='true'
                      className={cn(
                        'h-px min-w-4 flex-1 transition-colors',
                        index < creatorStep ? 'bg-foreground/40' : 'bg-border'
                      )}
                    />
                  ) : null}
                </li>
              ))}
            </ol>
          </header>

          <div
            className={cn(
              'grid items-start gap-5',
              creatorStep < 2 && 'lg:grid-cols-[minmax(0,1fr)_19rem]'
            )}
          >
            <section aria-labelledby='clone-wizard-step' className='min-w-0'>
              <h2
                id='clone-wizard-step'
                ref={stepHeading}
                tabIndex={-1}
                className='sr-only'
              >
                {steps[creatorStep]}
              </h2>
              {resultPanel ??
                (editingDetails ? (
                  <div className='space-y-4'>
                    <CreatorAudioPlayer
                      src={sampleUrl}
                      title={t('Audio sample')}
                      className='bg-card px-4 py-3'
                    />
                    <fieldset disabled={submitting} className='min-w-0'>
                      {detailsPanel}
                    </fieldset>
                    {submitPanel}
                  </div>
                ) : (
                  samplePanel
                ))}
            </section>

            {creatorStep === 0 ? (
              <aside
                aria-label={t('Clone a voice')}
                className='grid gap-4 lg:sticky lg:top-6'
              >
                <Card className='gap-0 py-0'>
                  <CardHeader className='px-5 pt-5 pb-4'>
                    <CardTitle>{t('Tips for a great clone')}</CardTitle>
                  </CardHeader>
                  <CardContent className='px-5 pb-5'>
                    <ul className='space-y-3.5'>
                      {tips.map((tip) => (
                        <li key={tip.text} className='flex items-start gap-3'>
                          <span className='anx-icon-tile bg-muted text-foreground grid size-8 shrink-0 place-items-center rounded-lg'>
                            <tip.icon className='size-4' aria-hidden='true' />
                          </span>
                          <p className='text-muted-foreground pt-1 text-xs leading-relaxed'>
                            {tip.text}
                          </p>
                        </li>
                      ))}
                    </ul>
                    <Button
                      type='button'
                      variant='outline'
                      size='sm'
                      className='mt-5 w-full'
                      onClick={() =>
                        void navigate({
                          to: '/voice-studio',
                          search: { tool: 'isolation' },
                        })
                      }
                    >
                      <Waves className='size-4' aria-hidden='true' />
                      {t('Remove background noise first')}
                    </Button>
                  </CardContent>
                </Card>
                <Card className='bg-muted/35 gap-0 border-0 py-0 ring-1'>
                  <CardContent className='flex gap-3 px-5 py-4'>
                    <ShieldCheck
                      className='text-muted-foreground mt-0.5 size-4 shrink-0'
                      aria-hidden='true'
                    />
                    <div className='space-y-1'>
                      <p className='text-sm font-medium'>
                        {t('Private — only me')}
                      </p>
                      <p className='text-muted-foreground text-xs leading-relaxed'>
                        {t(
                          'A private voice only appears in your own list and cannot be used by others.'
                        )}
                      </p>
                    </div>
                  </CardContent>
                </Card>
              </aside>
            ) : null}

            {creatorStep === 1 ? (
              <aside
                aria-label={t('Clone a voice')}
                className='grid gap-4 lg:sticky lg:top-6'
              >
                <Card className='gap-0 py-0'>
                  <CardHeader className='px-5 py-5'>
                    <CardTitle>{t('Audio sample')}</CardTitle>
                    <CardDescription>
                      {t('Preview the new voice')}
                    </CardDescription>
                  </CardHeader>
                  <CardContent className='px-5 pb-5'>
                    <CreatorAudioPlayer src={sampleUrl} />
                  </CardContent>
                </Card>
                <Card className='bg-muted/35 gap-0 border-0 py-0 ring-1'>
                  <CardContent className='flex gap-3 px-5 py-4'>
                    <LockKeyhole
                      className='text-muted-foreground mt-0.5 size-4 shrink-0'
                      aria-hidden='true'
                    />
                    <div className='space-y-1'>
                      <p className='text-sm font-medium'>
                        {t('Voice settings')}
                      </p>
                      <p className='text-muted-foreground text-xs leading-relaxed'>
                        {t(
                          'The name and labels are display metadata. They do not change how the voice sounds.'
                        )}
                      </p>
                    </div>
                  </CardContent>
                </Card>
              </aside>
            ) : null}
          </div>
        </div>
        {publicConfirmation}
      </div>
    )
  }

  if (resultPanel) {
    return (
      <div className='mx-auto w-full max-w-3xl space-y-4 p-4 sm:p-6'>
        {backButton}
        {resultPanel}
      </div>
    )
  }

  return (
    <div className='mx-auto w-full max-w-3xl space-y-5 p-4 sm:p-6'>
      <div className='flex'>{backButton}</div>
      <header className='space-y-3'>
        <div className='space-y-1'>
          <h1 className='text-2xl font-semibold tracking-tight'>
            {t('Clone a voice')}
          </h1>
          <p className='text-muted-foreground max-w-2xl text-sm leading-relaxed'>
            {t(
              'Upload or record clean speech. This page follows the official ElevenLabs clone settings: no automatic purification, and the recording is cloned as-is.'
            )}
          </p>
        </div>
        <ol
          aria-label={t('Clone a voice')}
          className='flex flex-wrap items-center gap-2 text-xs'
        >
          {[
            { num: '1', label: t('Audio sample'), done: Boolean(file) },
            { num: '2', label: t('Voice name'), done: Boolean(name.trim()) },
            {
              num: '3',
              label: t('Create the clone'),
              done: canSubmit,
            },
          ].map((step) => (
            <li
              key={step.num}
              className={
                step.done
                  ? 'border-primary/40 bg-primary/10 text-primary inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-medium'
                  : 'border-border bg-muted/40 text-muted-foreground inline-flex items-center gap-1.5 rounded-full border px-3 py-1'
              }
            >
              <span
                aria-hidden='true'
                className={
                  step.done
                    ? 'bg-primary text-primary-foreground inline-flex size-4 items-center justify-center rounded-full text-[10px] font-semibold'
                    : 'bg-muted-foreground/20 text-muted-foreground inline-flex size-4 items-center justify-center rounded-full text-[10px] font-semibold'
                }
              >
                {step.num}
              </span>
              {step.label}
            </li>
          ))}
        </ol>
      </header>

      {samplePanel}
      {detailsPanel}
      {submitPanel}
      {publicConfirmation}
    </div>
  )
}
