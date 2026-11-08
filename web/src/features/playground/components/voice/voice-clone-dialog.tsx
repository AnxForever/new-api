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
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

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
import { Switch } from '@/components/ui/switch'

const LANGUAGES = [
  'Chinese',
  'English',
  'Japanese',
  'Korean',
  'Vietnamese',
  'Spanish',
  'French',
  'German',
  'Portuguese',
  'Russian',
]

const PREVIEW_TEXT: Record<string, string> = {
  Chinese: '你好，这是我的自定义音色试听。',
  English: 'Hello, this is a preview of my cloned voice.',
  Japanese: 'こんにちは、これは私のクローン音声のプレビューです。',
  Korean: '안녕하세요, 제 복제 음성 미리보기입니다.',
  Vietnamese: 'Xin chào, đây là bản xem trước giọng nói của tôi.',
}

interface VoiceCloneDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onClone: (
    form: FormData,
    visibility: 'public' | 'private'
  ) => Promise<boolean>
}

export function VoiceCloneDialog({
  open,
  onOpenChange,
  onClone,
}: VoiceCloneDialogProps) {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [name, setName] = useState('')
  const [language, setLanguage] = useState('Chinese')
  const [gender, setGender] = useState('Female')
  const [removeNoise, setRemoveNoise] = useState(true)
  const [visibility, setVisibility] = useState<'public' | 'private'>('private')
  const [previewText, setPreviewText] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)

  const reset = () => {
    setFile(null)
    setName('')
    setLanguage('Chinese')
    setGender('Female')
    setRemoveNoise(true)
    setVisibility('private')
    setPreviewText('')
    if (inputRef.current) inputRef.current.value = ''
  }

  const close = (next: boolean) => {
    if (isSubmitting) return
    if (!next) reset()
    onOpenChange(next)
  }

  const handleSubmit = async () => {
    if (!file || !name.trim() || isSubmitting) return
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
      description={t(
        'Upload a clean recording. Cloning usually takes a few minutes.'
      )}
      contentClassName='sm:max-w-lg'
      bodyClassName='space-y-4'
      footer={
        <>
          <Button variant='outline' onClick={() => close(false)}>
            {t('Cancel')}
          </Button>
          <Button
            onClick={handleSubmit}
            disabled={!file || !name.trim() || isSubmitting}
          >
            {isSubmitting ? t('Cloning...') : t('Start cloning')}
          </Button>
        </>
      }
    >
      <div className='space-y-2'>
        <Label htmlFor='voice-sample'>{t('Audio sample')}</Label>
        <Input
          id='voice-sample'
          ref={inputRef}
          type='file'
          accept='audio/*,video/*'
          onChange={(event) => setFile(event.target.files?.[0] ?? null)}
        />
        <p className='text-muted-foreground text-xs'>
          {t(
            'Record 10 seconds to 5 minutes of quiet speech; 30 seconds or more works best. MP3, WAV and M4A are supported, and the file must be under 20 MB.'
          )}
        </p>
      </div>

      <div className='space-y-2'>
        <Label htmlFor='voice-name'>{t('Voice name')}</Label>
        <Input
          id='voice-name'
          maxLength={64}
          value={name}
          placeholder={t('e.g. My narrator')}
          onChange={(event) => setName(event.target.value)}
        />
      </div>

      <div className='grid grid-cols-2 gap-3'>
        <div className='space-y-2'>
          <Label>{t('Language')}</Label>
          <Select
            items={LANGUAGES.map((item) => ({ value: item, label: item }))}
            value={language}
            onValueChange={(value) => value && setLanguage(value)}
          >
            <SelectTrigger className='w-full'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {LANGUAGES.map((item) => (
                <SelectItem key={item} value={item}>
                  {item}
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

      <div className='space-y-2'>
        <Label>{t('Who can use this voice?')}</Label>
        <Select
          items={[
            { value: 'public', label: t('Public — everyone on this site') },
            { value: 'private', label: t('Private — only me') },
          ]}
          value={visibility}
          onValueChange={(value) =>
            value && setVisibility(value as 'public' | 'private')
          }
        >
          <SelectTrigger className='w-full'>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value='public'>
              {t('Public — everyone on this site')}
            </SelectItem>
            <SelectItem value='private'>
              {t('Private — only me')}
            </SelectItem>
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

      <div className='space-y-2'>
        <Label htmlFor='voice-preview'>{t('Preview text (optional)')}</Label>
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
          <p className='text-sm font-medium'>{t('Remove background noise')}</p>
          <p className='text-muted-foreground text-xs'>
            {t('Cleaner samples produce more stable voices.')}
          </p>
        </div>
        <Switch checked={removeNoise} onCheckedChange={setRemoveNoise} />
      </div>
    </Dialog>
  )
}
