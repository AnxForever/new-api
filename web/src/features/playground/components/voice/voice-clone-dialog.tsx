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
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { toIntlLocale } from '@/i18n/languages'
import { cn } from '@/lib/utils'

import { isolateAudio } from '@/features/voice-tools/api'
import { getOfficialCloneQuota } from '../../api'
import {
  OFFICIAL_VOICE_GROUP,
  THIRD_PARTY_VOICE_GROUP,
} from '../../lib/voice/voice-model-options'
import { translateVoiceAccent } from '../../lib/voice/voice-library-labels'
import type { OfficialCloneQuota } from '../../types'

/** Accent tokens the provider recognises; the value is stored as a voice label. */
const ACCENT_OPTIONS = [
  'mandarin',
  'cantonese',
  'standard',
  'beijing',
  'taiwanese',
  'sichuan',
  'northeastern',
  'american',
  'british',
  'australian',
  'canadian',
  'indian',
  'irish',
  'scottish',
  'new_zealand',
  'south_african',
  'transatlantic',
  'european',
  'italian',
  'german',
  'french',
  'spanish',
  'russian',
]

// The value is what the adapter expects in language_tag; the code only feeds
// Intl.DisplayNames so the picker reads 中文 / 英语 instead of raw English.
const LANGUAGES: Array<{ value: string; code: string }> = [
  { value: 'Chinese', code: 'zh' },
  { value: 'English', code: 'en' },
  { value: 'Japanese', code: 'ja' },
  { value: 'Korean', code: 'ko' },
  { value: 'Vietnamese', code: 'vi' },
  { value: 'Spanish', code: 'es' },
  { value: 'French', code: 'fr' },
  { value: 'German', code: 'de' },
  { value: 'Portuguese', code: 'pt' },
  { value: 'Russian', code: 'ru' },
]

function languageLabel(
  code: string,
  fallback: string,
  locale: string | undefined
) {
  try {
    return (
      new Intl.DisplayNames(locale ? [locale] : undefined, {
        type: 'language',
      }).of(code) || fallback
    )
  } catch {
    return fallback
  }
}

const PREVIEW_TEXT: Record<string, string> = {
  Chinese: '你好，这是我的自定义音色试听。',
  English: 'Hello, this is a preview of my cloned voice.',
  Japanese: 'こんにちは、これは私のクローン音声のプレビューです。',
  Korean: '안녕하세요, 제 복제 음성 미리보기입니다.',
  Vietnamese: 'Xin chào, đây là bản xem trước giọng nói của tôi.',
}

// 官方克隆的名字上限比标准克隆短，后端按 40 个字符校验。
const OFFICIAL_NAME_MAX = 40
const STANDARD_NAME_MAX = 64
// The adapter refuses anything above this, so catch it before the upload.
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

type CloneEngine = 'standard' | 'official'

interface VoiceCloneDialogProps {
  open: boolean
  /** The adapter channel is resolved from the model, so the quota needs it. */
  model: string
  group: string
  /** Optional: lets the dialog offer the free route when official is down. */
  onSwitchGroup?: (group: string) => void
  onOpenChange: (open: boolean) => void
  onClone: (
    form: FormData,
    visibility: 'public' | 'private'
  ) => Promise<boolean>
  onCloneOfficial: (form: FormData) => Promise<boolean>
}

interface OfficialQuotaLeft {
  slots: number
  edits: number
  clones: number
  ops: number
}

function officialQuotaLeft(quota: OfficialCloneQuota): OfficialQuotaLeft {
  const { account, user } = quota
  return {
    slots: Math.max(0, account.slot_limit - account.slots_used),
    edits: Math.max(0, account.edit_limit - account.edits_used),
    clones: Math.max(0, user.max_clones - user.clones),
    ops: Math.max(0, user.max_ops - user.ops_30d),
  }
}

export function VoiceCloneDialog({
  open,
  model,
  group,
  onSwitchGroup,
  onOpenChange,
  onClone,
  onCloneOfficial,
}: VoiceCloneDialogProps) {
  const { t, i18n } = useTranslation()
  const inputRef = useRef<HTMLInputElement>(null)
  const [engine, setEngine] = useState<CloneEngine>('standard')
  const [file, setFile] = useState<File | null>(null)
  const [sampleUrl, setSampleUrl] = useState('')
  const [sampleSeconds, setSampleSeconds] = useState(0)
  const [sampleError, setSampleError] = useState('')
  const [name, setName] = useState('')
  const [language, setLanguage] = useState('Chinese')
  const [gender, setGender] = useState('Female')
  const [accent, setAccent] = useState('none')
  const [removeNoise, setRemoveNoise] = useState(true)
  const [visibility, setVisibility] = useState<'public' | 'private'>('private')
  const [previewText, setPreviewText] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isIsolating, setIsIsolating] = useState(false)
  const [isolatedApplied, setIsolatedApplied] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [confirmPublic, setConfirmPublic] = useState(false)

  // 每次打开都重新查：名额是全站共享的，随时在变。
  const quotaQuery = useQuery({
    queryKey: ['official-clone-quota', model, group],
    queryFn: () => getOfficialCloneQuota(model, group),
    enabled: open && !!model,
    staleTime: 0,
    // 官方账号那边偶尔一次读超时，紧接着的第二次通常就能过；失败后还留一个
    // 「重新查询」按钮，别让用户只剩关掉重开这一条路。
    retry: 1,
    retryDelay: 1500,
  })
  const displayLocale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const languageItems = LANGUAGES.map((item) => ({
    value: item.value,
    label: languageLabel(item.code, item.value, displayLocale),
  }))
  const accentItems = [
    { value: 'none', label: t('No accent') },
    ...ACCENT_OPTIONS.map((token) => ({
      value: token,
      label: translateVoiceAccent(token, t),
    })),
  ]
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
  // 这些情况后端一定会拒绝，提前把官方选项关掉并说明原因。全站名额满了
  // 不算：后端会先收起一个 7 天没用的音色腾位置。
  let officialBlockedReason = ''
  if (quotaQuery.isPending || (quotaQuery.isFetching && !quota)) {
    officialBlockedReason = t('Checking official slots...')
  } else if (!quota || !quotaLeft) {
    // 换到「语音-第三方」之后那个切分组的按钮就没了，文案也别再指着它。
    officialBlockedReason =
      group === OFFICIAL_VOICE_GROUP && onSwitchGroup
        ? t(
            'The official slots could not be read right now — the voice provider is slow to answer, not a mistake on your side. Wait a minute and click Check the slots again, or use the free Standard route shown under the other engine.'
          )
        : t(
            'The official slots could not be read right now — the voice provider is slow to answer, not a mistake on your side. Wait a minute and click Check the slots again.'
          )
  } else if (quotaLeft.edits === 0) {
    officialBlockedReason = resetDate
      ? t(
          'Official clones are used up this month. They come back on {{date}}; use Standard for now.',
          { date: resetDate }
        )
      : t('Official clones are used up this month. Use Standard for now.')
  } else if (quotaLeft.clones === 0) {
    officialBlockedReason = t(
      'You already have {{max}} official voices. Put one away or delete it to make a new one.',
      { max: quota.user.max_clones }
    )
  } else if (quotaLeft.ops === 0) {
    officialBlockedReason = t(
      'Official voices can be created or enabled {{max}} times in 30 days, and you have used them all. Try again in a few days, or use Standard.',
      { max: quota.user.max_ops }
    )
  }
  // 官方分组里只给官方引擎：标准克隆虽然会在第一次合成时自动搬到官方，
  // 但那是用合成样本二次克隆，不如直接拿原始录音做官方克隆像。
  const standardBlockedReason =
    group === OFFICIAL_VOICE_GROUP
      ? t(
          'In the 语音-官方 group, clone with the official engine: it learns from your real recording, so it sounds closer. To clone free with the standard engine, switch the group to 语音-第三方 first.'
        )
      : ''
  const isOfficial = engine === 'official'

  // 每次打开按当前分组给一个能用的默认引擎，别让上次的选择留在这里。
  useEffect(() => {
    if (!open) return
    setEngine(group === OFFICIAL_VOICE_GROUP ? 'official' : 'standard')
  }, [open, group])

  // 长克隆时给个秒数，用户知道请求还活着；关掉弹窗也不会中断。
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

  // Let the object URL go when the sample changes, the dialog closes or the
  // page unmounts; otherwise a long session leaks one blob per pick.
  useEffect(() => {
    if (!sampleUrl) return
    return () => URL.revokeObjectURL(sampleUrl)
  }, [sampleUrl])

  // 选完就能先听一遍，不用等提交完才发现选错了文件。
  const chooseSample = (next: File | null, fromIsolation = false) => {
    setFile(next)
    setSampleSeconds(0)
    setSampleError('')
    setIsolatedApplied(fromIsolation)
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

  const isolateSample = async () => {
    if (!file || isIsolating || isSubmitting || sampleError) return
    if (sampleSeconds > 0 && sampleSeconds < 4.6) {
      toast.error(
        t('Audio isolation needs at least 5 seconds of speech.')
      )
      return
    }
    setIsIsolating(true)
    try {
      const cleaned = await isolateAudio(file, 'user')
      const baseName = file.name.replace(/\.[^.]+$/, '') || 'sample'
      const cleanedFile = new File([cleaned], `${baseName}-clean.mp3`, {
        type: cleaned.type || 'audio/mpeg',
      })
      chooseSample(cleanedFile, true)
      toast.success(
        t('Background noise removed. Preview the purified sample below.')
      )
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setIsIsolating(false)
    }
  }

  const changeEngine = (next: CloneEngine) => {
    if (next === 'standard' && standardBlockedReason) return
    setEngine(next)
    if (next === 'official') {
      setName((prev) => prev.slice(0, OFFICIAL_NAME_MAX))
    }
  }

  // 公开前先让用户确认声音授权，确认后才真正切到公开。
  const changeVisibility = (next: 'public' | 'private') => {
    if (next === 'public') {
      setConfirmPublic(true)
      return
    }
    setVisibility('private')
  }

  const reset = () => {
    setEngine(group === OFFICIAL_VOICE_GROUP ? 'official' : 'standard')
    setFile(null)
    setSampleUrl('')
    setSampleSeconds(0)
    setSampleError('')
    setName('')
    setLanguage('Chinese')
    setGender('Female')
    setAccent('none')
    setRemoveNoise(true)
    setIsolatedApplied(false)
    setIsIsolating(false)
    setVisibility('private')
    setPreviewText('')
    if (inputRef.current) inputRef.current.value = ''
  }

  // 标准克隆要跑几分钟。关掉窗口不等于放弃：请求还在跑，做完会自己出现在
  // 「自定义音色」里，所以不把用户锁在弹窗里。
  const close = (next: boolean) => {
    if (!next) {
      if (isSubmitting) {
        toast.info(
          t(
            'Cloning continues in the background. The voice shows up under Custom voices when it is ready.'
          )
        )
      }
      reset()
    }
    onOpenChange(next)
  }

  const submitOfficial = async (sample: File) => {
    if (officialBlockedReason) return
    const form = new FormData()
    form.append('file', sample)
    form.append('name', name.trim())
    form.append('visibility', visibility)
    // Display metadata for the clone card; the backend stores it verbatim.
    form.append('language_tag', language)
    form.append('gender', gender)
    if (accent !== 'none') form.append('accent', accent)
    if (visibility === 'public') form.append('consent', 'true')
    setIsSubmitting(true)
    const ok = await onCloneOfficial(form)
    setIsSubmitting(false)
    if (ok) {
      reset()
      onOpenChange(false)
    }
  }

  const handleSubmit = async () => {
    if (!file || !name.trim() || isSubmitting || sampleError) return
    if (isOfficial) {
      await submitOfficial(file)
      return
    }
    // 官方分组下标准引擎做出来的音色无法在这个分组里用，宁可不提交。
    if (standardBlockedReason) return
    const form = new FormData()
    form.append('file', file)
    form.append('voice_name', name.trim())
    form.append('language_tag', language)
    form.append('gender', gender)
    form.append('need_noise_reduction', removeNoise ? 'true' : 'false')
    form.append(
      'preview_text',
      previewText.trim() || PREVIEW_TEXT[language] || PREVIEW_TEXT.English
    )
    setIsSubmitting(true)
    const ok = await onClone(form, visibility)
    setIsSubmitting(false)
    if (ok) {
      reset()
      onOpenChange(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={close}
      title={t('Clone a voice')}
      description={
        isOfficial
          ? t(
              'Upload a clean recording. An official clone is ready in about 10 seconds.'
            )
          : t('Upload a clean recording. Cloning usually takes a few minutes.')
      }
      contentClassName='sm:max-w-lg'
      bodyClassName='space-y-4'
      footer={
        <>
          <Button variant='outline' onClick={() => close(false)}>
            {t('Cancel')}
          </Button>
          <Button
            onClick={handleSubmit}
            disabled={
              !file ||
              !name.trim() ||
              isSubmitting ||
              !!sampleError ||
              (isOfficial && !!officialBlockedReason) ||
              (!isOfficial && !!standardBlockedReason)
            }
          >
            {isSubmitting
              ? t('Cloning... {{seconds}}s', { seconds: elapsed })
              : t('Start cloning')}
          </Button>
        </>
      }
    >
      <div className='space-y-2'>
        <Label>{t('Engine')}</Label>
        <RadioGroup
          value={engine}
          onValueChange={(value) => changeEngine(value as CloneEngine)}
        >
          <label
            htmlFor='voice-engine-standard'
            className={cn(
              'has-data-checked:border-primary/40 has-data-checked:bg-primary/5 flex items-start gap-3 rounded-lg border p-3',
              standardBlockedReason ? 'cursor-not-allowed' : 'cursor-pointer'
            )}
          >
            <RadioGroupItem
              value='standard'
              id='voice-engine-standard'
              className='mt-0.5'
              disabled={!!standardBlockedReason}
            />
            <span className='min-w-0 space-y-1'>
              <span className='block text-sm font-medium'>
                {t('Standard (unlimited)')}
              </span>
              {standardBlockedReason ? (
                <>
                  <span className='text-muted-foreground block text-xs'>
                    {standardBlockedReason}
                  </span>
                  {onSwitchGroup ? (
                    <Button
                      type='button'
                      variant='outline'
                      size='sm'
                      className='mt-1'
                      onClick={() => onSwitchGroup(THIRD_PARTY_VOICE_GROUP)}
                    >
                      {t('Switch to 语音-第三方 and clone for free')}
                    </Button>
                  ) : null}
                </>
              ) : null}
            </span>
          </label>
          <label
            htmlFor='voice-engine-official'
            className={cn(
              'has-data-checked:border-primary/40 has-data-checked:bg-primary/5 flex items-start gap-3 rounded-lg border p-3',
              officialBlockedReason ? 'cursor-not-allowed' : 'cursor-pointer'
            )}
          >
            <RadioGroupItem
              value='official'
              id='voice-engine-official'
              className='mt-0.5'
              disabled={!!officialBlockedReason}
            />
            <span className='min-w-0 space-y-1'>
              <span className='block text-sm font-medium'>
                {t('Official (better quality, supports emotion tags)')}
              </span>
              <span className='text-muted-foreground block text-xs'>
                {t(
                  'Site-wide slots are limited. A voice unused for 7 days is put away; click Enable to bring it back. It only works in the 语音-官方 group and is billed at the official price.'
                )}
              </span>
              {quotaLeft ? (
                <span className='text-muted-foreground block text-xs'>
                  {t(
                    'Slots left: {{slots}} · Uses left this month: {{edits}}',
                    { slots: quotaLeft.slots, edits: quotaLeft.edits }
                  )}
                  <br />
                  {t(
                    'You can create {{clones}} more, and do {{ops}} more in 30 days',
                    { clones: quotaLeft.clones, ops: quotaLeft.ops }
                  )}
                  {quotaLeft.slots === 0 && !officialBlockedReason ? (
                    <>
                      <br />
                      {t(
                        'Slots are full: a voice unused for 7 days will be put away to make room.'
                      )}
                    </>
                  ) : null}
                </span>
              ) : null}
              {officialBlockedReason ? (
                <span
                  className={cn(
                    'block text-xs',
                    quotaQuery.isPending || quotaQuery.isFetching
                      ? 'text-muted-foreground'
                      : 'text-destructive'
                  )}
                >
                  {officialBlockedReason}
                </span>
              ) : null}
              {quotaUnknown ? (
                <span className='mt-1 flex flex-wrap items-center gap-2'>
                  <Button
                    type='button'
                    variant='outline'
                    size='sm'
                    onClick={() => quotaQuery.refetch()}
                  >
                    {t('Check the slots again')}
                  </Button>
                </span>
              ) : null}
            </span>
          </label>
        </RadioGroup>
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
            <div className='flex flex-wrap items-center justify-between gap-2 pt-1'>
              <Button
                type='button'
                variant='outline'
                size='sm'
                disabled={
                  isIsolating ||
                  isSubmitting ||
                  !!sampleError ||
                  (sampleSeconds > 0 && sampleSeconds < 4.6)
                }
                onClick={() => void isolateSample()}
              >
                {isIsolating
                  ? t('Purifying audio…')
                  : isolatedApplied
                    ? t('Purified sample ready')
                    : t('Purify sample with Audio Isolation')}
              </Button>
              <span className='text-muted-foreground text-xs'>
                {t('Strips BGM and noise first (>= 5s).')}
              </span>
            </div>
          </div>
        ) : null}
      </div>

      <div className='space-y-2'>
        <Label htmlFor='voice-name'>{t('Voice name')}</Label>
        <Input
          id='voice-name'
          maxLength={isOfficial ? OFFICIAL_NAME_MAX : STANDARD_NAME_MAX}
          value={name}
          placeholder={t('e.g. My narrator')}
          onChange={(event) => setName(event.target.value)}
        />
      </div>

      {/* 语言和性别两个引擎都要：官方克隆以前不带这两个字段，列表里永远显示
          "未知语言"。试听文本和降噪只有标准引擎用得上。 */}
      <div className='grid grid-cols-2 gap-3'>
        <div className='space-y-2'>
          <Label>{t('Language')}</Label>
          <Select
            items={languageItems}
            value={language}
            onValueChange={(value) => value && setLanguage(value)}
          >
            <SelectTrigger className='w-full'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {languageItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className='space-y-2'>
          <Label>{t('Gender')}</Label>
          <Select
            items={[
              { value: 'Female', label: t('Female') },
              { value: 'Male', label: t('Male') },
            ]}
            value={gender}
            onValueChange={(value) => value && setGender(value)}
          >
            <SelectTrigger className='w-full'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value='Female'>{t('Female')}</SelectItem>
              <SelectItem value='Male'>{t('Male')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* 口音只是官方克隆的展示标签，不参与声音生成；标准引擎没有这个字段。 */}
      {isOfficial ? (
        <div className='space-y-2'>
          <Label>{t('Accent')}</Label>
          <Select
            items={accentItems}
            value={accent}
            onValueChange={(value) => value && setAccent(value)}
          >
            <SelectTrigger className='w-full' aria-label={t('Accent')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {accentItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className='text-muted-foreground text-xs'>
            {t(
              'Accent is a display label only. It does not change how the cloned voice sounds.'
            )}
          </p>
        </div>
      ) : null}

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

      {isOfficial ? null : (
        <>
          <div className='space-y-2'>
            <Label htmlFor='voice-preview'>
              {t('Preview text (optional)')}
            </Label>
            <Input
              id='voice-preview'
              maxLength={200}
              value={previewText}
              placeholder={PREVIEW_TEXT[language] ?? PREVIEW_TEXT.English}
              onChange={(event) => setPreviewText(event.target.value)}
            />
          </div>

          <div className='flex items-center justify-between gap-3'>
            <div>
              <p className='text-sm font-medium'>
                {t('Remove background noise')}
              </p>
              <p className='text-muted-foreground text-xs'>
                {t('Cleaner samples produce more stable voices.')}
              </p>
            </div>
            <Switch checked={removeNoise} onCheckedChange={setRemoveNoise} />
          </div>
        </>
      )}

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
