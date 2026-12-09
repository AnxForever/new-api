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
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  translateVoiceAccent,
  VOICE_LABEL_ACCENTS,
  VOICE_LABEL_LANGUAGES,
} from '@/features/playground/lib/voice/voice-library-labels'
import type { VoiceOption } from '@/features/playground/types'

export interface OwnedVoiceEdit {
  name: string
  labels: { language_tag: string; gender: string; accent: string }
}

// Name, language, gender and accent are display labels only: the recording
// and the voice id stay the same, so saving costs no slot or monthly edit.
// The parent remounts this per voice, so the drafts start from its labels.
export function OwnedVoiceEditDialog(props: {
  voice: VoiceOption | null
  isLoading: boolean
  onOpenChange: (open: boolean) => void
  onSave: (edit: OwnedVoiceEdit) => void
}) {
  const { t } = useTranslation()
  const [name, setName] = useState(props.voice?.name ?? '')
  const [language, setLanguage] = useState(props.voice?.labels?.language ?? '')
  const [gender, setGender] = useState(props.voice?.labels?.gender ?? '')
  const [accent, setAccent] = useState(props.voice?.labels?.accent ?? '')

  const trimmed = name.trim()
  const unchanged =
    trimmed === props.voice?.name &&
    language === (props.voice?.labels?.language ?? '') &&
    gender === (props.voice?.labels?.gender ?? '') &&
    accent === (props.voice?.labels?.accent ?? '')
  const save = () => {
    if (!trimmed || unchanged) return
    props.onSave({
      name: trimmed,
      labels: { language_tag: language, gender, accent },
    })
  }

  return (
    <ConfirmDialog
      open={props.voice !== null}
      onOpenChange={props.onOpenChange}
      title={t('Edit this voice')}
      desc={t(
        'Name, language, gender and accent are display labels. The recording and the voice id stay the same.'
      )}
      confirmText={t('Save')}
      isLoading={props.isLoading}
      disabled={!trimmed || unchanged}
      handleConfirm={save}
    >
      <Input
        aria-label={t('Voice name')}
        maxLength={40}
        placeholder={t('Voice name')}
        value={name}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return
          event.preventDefault()
          save()
        }}
      />
      <div className='grid gap-3 sm:grid-cols-3'>
        <div className='space-y-2'>
          <Label>{t('Language')}</Label>
          <Select
            items={[
              { value: '', label: t('Not set') },
              ...VOICE_LABEL_LANGUAGES.map((value) => ({
                value,
                label: value,
              })),
            ]}
            value={language}
            onValueChange={(value) => setLanguage(value ?? '')}
          >
            <SelectTrigger aria-label={t('Language')} className='w-full'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value=''>{t('Not set')}</SelectItem>
              {VOICE_LABEL_LANGUAGES.map((value) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className='space-y-2'>
          <Label>{t('Gender')}</Label>
          <Select
            items={[
              { value: '', label: t('Not set') },
              { value: 'Female', label: t('Female') },
              { value: 'Male', label: t('Male') },
            ]}
            value={gender}
            onValueChange={(value) => setGender(value ?? '')}
          >
            <SelectTrigger aria-label={t('Gender')} className='w-full'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value=''>{t('Not set')}</SelectItem>
              <SelectItem value='Female'>{t('Female')}</SelectItem>
              <SelectItem value='Male'>{t('Male')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className='space-y-2'>
          <Label>{t('Accent')}</Label>
          <Select
            items={[
              { value: '', label: t('Not set') },
              ...VOICE_LABEL_ACCENTS.map((value) => ({
                value,
                label: translateVoiceAccent(value, t),
              })),
            ]}
            value={accent}
            onValueChange={(value) => setAccent(value ?? '')}
          >
            <SelectTrigger aria-label={t('Accent')} className='w-full'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value=''>{t('Not set')}</SelectItem>
              {VOICE_LABEL_ACCENTS.map((value) => (
                <SelectItem key={value} value={value}>
                  {translateVoiceAccent(value, t)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
    </ConfirmDialog>
  )
}
