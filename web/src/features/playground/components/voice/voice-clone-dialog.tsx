/*
 * Copyright (C) 2023-2026 QuantumNous
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as
 * published by the Free Software Foundation, either version 3 of the
 * License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 * For commercial licensing, please contact support@quantumnous.com
 */
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { toIntlLocale } from '@/i18n/languages'
import { cn } from '@/lib/utils'

import { getOfficialCloneQuota } from '../../api'
import type { OfficialCloneQuota } from '../../types'
import { CloneLabelFields } from './clone-label-fields'

const OFFICIAL_NAME_MAX = 40
const MAX_SAMPLE_BYTES = 20 * 1024 * 1024
const MIN_SAMPLE_SECONDS = 10
const GOOD_SAMPLE_SECONDS = 30

function formatSampleSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function formatSampleLength(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds))
  const minutes = Math.floor(whole / 60)
  const rest = whole % 60
  return minutes > 0
    ? `${minutes}:${String(rest).padStart(2, '0')}`
    : `${rest}s`
}

interface VoiceCloneDialogProps {
  open: boolean
  model: string
  group: string
  onOpenChange: (open: boolean) => void
  onCloneOfficial: (form: FormData) => Promise<boolean>
}

interface OfficialQuotaLeft {
  slots: number | null
  edits: number | null
  clones: number
  ops: number
}

function officialQuotaLeft(quota: OfficialCloneQuota): OfficialQuotaLeft {
  const { account, user } = quota
  const fish = account.slot_limit < 0 || account.edit_limit < 0
  return {
    slots: fish ? null : Math.max(0, account.slot_limit - account.slots_used),
    edits: fish ? null : Math.max(0, account.edit_limit - account.edits_used),
    clones: Math.max(0, user.max_clones - user.clones),
    ops: Math.max(0, user.max_ops - user.ops_30d),
  }
}

export function VoiceCloneDialog({
  open,
  model,
  group,
  onOpenChange,
  onCloneOfficial,
}: VoiceCloneDialogProps) {
  const { t, i18n } = useTranslation()
  const inputRef = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [sampleUrl, setSampleUrl] = useState('')
  const [sampleSeconds, setSampleSeconds] = useState(0)
  const [sampleError, setSampleError] = useState('')
  const [name, setName] = useState('')
  const [language, setLanguage] = useState('Chinese')
  const [gender, setGender] = useState('Female')
  const [accent, setAccent] = useState('none')
  const [visibility, setVisibility] = useState<'public' | 'private'>('private')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [confirmPublic, setConfirmPublic] = useState(false)

  const quotaQuery = useQuery({
    queryKey: ['official-clone-quota', model, group],
    queryFn: () => getOfficialCloneQuota(model, group),
    enabled: open && !!model,
    staleTime: 0,
    retry: 1,
    retryDelay: 1500,
  })
  const quota = quotaQuery.data
  const quotaLeft = quota ? officialQuotaLeft(quota) : null
  const quotaUnknown =
    !quotaQuery.isPending && !quotaQuery.isFetching && !quotaLeft
  const resetDate = quota?.account.reset_unix
    ? new Date(quota.account.reset_unix * 1000).toLocaleDateString(
        toIntlLocale(i18n.resolvedLanguage || i18n.language),
        { month: 'numeric', day: 'numeric' }
      )
    : ''

  let blockedReason = ''
  if (quotaQuery.isPending || (quotaQuery.isFetching && !quota)) {
    blockedReason = t('Checking official slots...')
  } else if (!quota || !quotaLeft) {
    blockedReason = t(
      'The official slots could not be read right now — the voice provider is slow to answer, not a mistake on your side. Wait a minute and click Check the slots again.'
    )
  } else if (quotaLeft.edits === 0) {
    blockedReason = resetDate
      ? t(
          'Official clones are used up this month. They come back on {{date}}.',
          {
            date: resetDate,
          }
        )
      : t('Official clones are used up this month.')
  } else if (quotaLeft.clones === 0) {
    blockedReason = t(
      'You already have {{max}} official voices. Put one away or delete it to make a new one.',
      { max: quota.user.max_clones }
    )
  } else if (quotaLeft.ops === 0) {
    blockedReason = t(
      'Official voices can be created or enabled {{max}} times in 30 days, and you have used them all. Try again in a few days.',
      { max: quota.user.max_ops }
    )
  }

  useEffect(() => {
    if (!open) return
    setFile(null)
    setSampleUrl('')
    setSampleSeconds(0)
    setSampleError('')
    setName('')
    setLanguage('Chinese')
    setGender('Female')
    setAccent('none')
    setVisibility('private')
    if (inputRef.current) inputRef.current.value = ''
  }, [open])

  useEffect(() => {
    if (!isSubmitting) {
      setElapsed(0)
      return
    }
    const started = Date.now()
    const timer = window.setInterval(
      () => setElapsed(Math.floor((Date.now() - started) / 1000)),
      1000
    )
    return () => window.clearInterval(timer)
  }, [isSubmitting])

  useEffect(() => {
    if (!sampleUrl) return
    return () => URL.revokeObjectURL(sampleUrl)
  }, [sampleUrl])

  const chooseSample = (next: File | null) => {
    setFile(next)
    setSampleSeconds(0)
    setSampleError('')
    setSampleUrl(next ? URL.createObjectURL(next) : '')
    if (next && next.size > MAX_SAMPLE_BYTES) {
      setSampleError(
        t(
          'This recording is {{size}}. The limit is 20 MB — trim it or export a lower bitrate first.',
          { size: formatSampleSize(next.size) }
        )
      )
    }
  }

  const changeVisibility = (next: 'public' | 'private') => {
    if (next === 'public') {
      setConfirmPublic(true)
      return
    }
    setVisibility('private')
  }

  const close = (next: boolean) => {
    if (!next && isSubmitting) {
      toast.info(
        t(
          'Cloning continues in the background. The voice shows up under Custom voices when it is ready.'
        )
      )
    }
    onOpenChange(next)
  }

  const submit = async () => {
    if (!file || !name.trim() || isSubmitting || sampleError || blockedReason) {
      return
    }
    const form = new FormData()
    form.append('file', file)
    form.append('name', name.trim())
    form.append('visibility', visibility)
    form.append('language_tag', language)
    form.append('gender', gender)
    if (accent !== 'none') form.append('accent', accent)
    if (visibility === 'public') form.append('consent', 'true')
    setIsSubmitting(true)
    try {
      const ok = await onCloneOfficial(form)
      if (ok) onOpenChange(false)
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={close}
      title={t('Clone a voice')}
      description={t(
        'Upload a clean recording. An official clone is ready in about 10 seconds.'
      )}
      contentClassName='sm:max-w-lg'
      bodyClassName='space-y-4'
      footer={
        <>
          <Button variant='outline' onClick={() => close(false)}>
            {t('Cancel')}
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={
              !file ||
              !name.trim() ||
              isSubmitting ||
              !!sampleError ||
              !!blockedReason
            }
          >
            {isSubmitting
              ? t('Cloning... {{seconds}}s', { seconds: elapsed })
              : t('Start cloning')}
          </Button>
        </>
      }
    >
      <div className='space-y-2 rounded-lg border p-3'>
        <p className='text-sm font-medium'>
          {t('Official (better quality, supports emotion tags)')}
        </p>
        <p className='text-muted-foreground text-xs'>
          {quota?.provider === 'fish'
            ? t(
                'Fish does not publish fixed account slot or monthly edit limits. It works in the 语音-官方 group and is billed at the official price.'
              )
            : t(
                'Site-wide slots are limited. A voice unused for 7 days is put away; click Enable to bring it back. It only works in the 语音-官方 group and is billed at the official price.'
              )}
        </p>
        {quotaLeft ? (
          <p className='text-muted-foreground text-xs'>
            {quotaLeft.slots === null || quotaLeft.edits === null
              ? t(
                  'Your personal voice and 30-day operation limits still apply.'
                )
              : t('Slots left: {{slots}} · Uses left this month: {{edits}}', {
                  slots: quotaLeft.slots,
                  edits: quotaLeft.edits,
                })}
            {' · '}
            {t(
              'You can create {{clones}} more, and do {{ops}} more in 30 days',
              {
                clones: quotaLeft.clones,
                ops: quotaLeft.ops,
              }
            )}
          </p>
        ) : null}
        {blockedReason ? (
          <p
            className={cn(
              'text-xs',
              quotaQuery.isPending || quotaQuery.isFetching
                ? 'text-muted-foreground'
                : 'text-destructive'
            )}
          >
            {blockedReason}
          </p>
        ) : null}
        {quotaUnknown ? (
          <Button
            type='button'
            variant='outline'
            size='sm'
            onClick={() => quotaQuery.refetch()}
          >
            {t('Check the slots again')}
          </Button>
        ) : null}
      </div>

      <div className='space-y-2'>
        <Label htmlFor='voice-sample'>{t('Audio sample')}</Label>
        <Input
          id='voice-sample'
          ref={inputRef}
          type='file'
          accept='audio/*,video/*'
          onChange={(event) => chooseSample(event.target.files?.[0] ?? null)}
        />
        <p className='text-muted-foreground text-xs'>
          {t(
            'Record 10 seconds to 5 minutes of quiet speech; 30 seconds or more works best. MP3, WAV and M4A are supported, and the file must be under 20 MB.'
          )}
        </p>
        {file ? (
          <div className='space-y-2 rounded-lg border p-3'>
            <div className='flex items-center justify-between gap-2 text-xs'>
              <span className='min-w-0 truncate font-medium'>{file.name}</span>
              <span className='text-muted-foreground shrink-0'>
                {formatSampleSize(file.size)}
              </span>
            </div>
            {sampleUrl ? (
              <audio
                aria-label={t('Listen to the recording before cloning')}
                className='w-full'
                controls
                preload='metadata'
                src={sampleUrl}
                onLoadedMetadata={(event) =>
                  setSampleSeconds(event.currentTarget.duration)
                }
              />
            ) : null}
            {sampleError ? (
              <p className='text-destructive text-xs'>{sampleError}</p>
            ) : null}
            {!sampleError &&
            sampleSeconds > 0 &&
            sampleSeconds < MIN_SAMPLE_SECONDS ? (
              <p className='text-destructive text-xs'>
                {t(
                  'This recording is only {{length}}. A clone needs at least 10 seconds, and 30 seconds or more sounds much closer to the original.',
                  { length: formatSampleLength(sampleSeconds) }
                )}
              </p>
            ) : null}
            {!sampleError &&
            sampleSeconds >= MIN_SAMPLE_SECONDS &&
            sampleSeconds < GOOD_SAMPLE_SECONDS ? (
              <p className='text-muted-foreground text-xs'>
                {t(
                  '{{length}} works, but 30 seconds or more sounds much closer to the original.',
                  { length: formatSampleLength(sampleSeconds) }
                )}
              </p>
            ) : null}
            {!sampleError && sampleSeconds > 300 ? (
              <p className='text-muted-foreground text-xs'>
                {t(
                  'That is {{length}} long. Anything over 5 minutes is trimmed by the provider, so a shorter clip is fine.',
                  { length: formatSampleLength(sampleSeconds) }
                )}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className='space-y-2'>
        <Label htmlFor='voice-name'>{t('Voice name')}</Label>
        <Input
          id='voice-name'
          maxLength={OFFICIAL_NAME_MAX}
          value={name}
          placeholder={t('e.g. My narrator')}
          onChange={(event) => setName(event.target.value)}
        />
      </div>

      <CloneLabelFields
        language={language}
        onLanguageChange={setLanguage}
        gender={gender}
        onGenderChange={setGender}
        accent={accent}
        onAccentChange={setAccent}
      />

      <div className='space-y-2'>
        <Label>{t('Who can use this voice?')}</Label>
        <Select
          items={[
            { value: 'public', label: t('Public — everyone on this site') },
            { value: 'private', label: t('Private — only me') },
          ]}
          value={visibility}
          onValueChange={(value) =>
            value && changeVisibility(value as 'public' | 'private')
          }
        >
          <SelectTrigger className='w-full'>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value='public'>
              {t('Public — everyone on this site')}
            </SelectItem>
            <SelectItem value='private'>{t('Private — only me')}</SelectItem>
          </SelectContent>
        </Select>
        <p className='text-muted-foreground text-xs'>
          {visibility === 'private'
            ? t(
                'A private voice only appears in your own list and cannot be used by others.'
              )
            : t('A public voice can be used by every user of this site.')}
        </p>
      </div>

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
        }}
      />
    </Dialog>
  )
}
