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
import { ArrowLeft } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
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
import { handleServerError } from '@/lib/handle-server-error'
import { ROLE } from '@/lib/roles'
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

  const [name, setName] = useState('')
  const [language, setLanguage] = useState('Chinese')
  const [gender, setGender] = useState('Female')
  const [accent, setAccent] = useState('none')
  const [visibility, setVisibility] = useState<'public' | 'private'>('private')
  const [confirmPublic, setConfirmPublic] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const [result, setResult] = useState<{ id: string; name: string } | null>(
    null
  )
  const [previewUrl, setPreviewUrl] = useState('')
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')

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
        slots: Math.max(
          0,
          quotaQuery.data.account.slot_limit -
            quotaQuery.data.account.slots_used
        ),
        edits: Math.max(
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
    if (!file || !name.trim() || blocked || submitting || !model) return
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
      setResult({ id, name: name.trim() })
      void loadPreview(id)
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
  }

  if (result) {
    return (
      <div className='mx-auto w-full max-w-3xl space-y-4 p-4 sm:p-6'>
        <Button
          type='button'
          variant='ghost'
          size='sm'
          onClick={() => void navigate({ to: '/voice-studio' })}
        >
          <ArrowLeft className='size-4' aria-hidden='true' />
          {t('Back to the studio')}
        </Button>
        <CloneResultPanel
          name={result.name}
          voiceId={result.id}
          previewUrl={previewUrl}
          previewLoading={previewLoading}
          previewError={previewError}
          onRetryPreview={() => void loadPreview(result.id)}
          onCreateAnother={reset}
        />
      </div>
    )
  }

  return (
    <div className='mx-auto w-full max-w-3xl space-y-5 p-4 sm:p-6'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <Button
          type='button'
          variant='ghost'
          size='sm'
          onClick={() => void navigate({ to: '/voice-studio' })}
        >
          <ArrowLeft className='size-4' aria-hidden='true' />
          {t('Back to the studio')}
        </Button>
      </div>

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
              done: Boolean(file && name.trim() && !blocked),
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

      <CloneSamplePanel
        file={file}
        url={sampleUrl}
        duration={sampleDuration}
        peaks={peaks}
        error={sampleError}
        warning={sampleWarning}
        disabled={submitting}
        onSelect={(next) => void handleSample(next)}
        onClear={clearSample}
      />
      <CloneDetailsPanel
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
      <CloneSubmitPanel
        quota={quota}
        isAdmin={isAdmin}
        blocked={blocked}
        submitting={submitting}
        canSubmit={Boolean(file && name.trim() && !blocked)}
        onSubmit={() => void submit()}
      />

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
          setConfirmPublic(false)
          toast.success(t('This voice will be public after it is created.'))
        }}
      />
    </div>
  )
}
