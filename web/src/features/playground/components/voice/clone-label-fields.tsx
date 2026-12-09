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
import { useTranslation } from 'react-i18next'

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

import { CLONE_ACCENTS, CLONE_LANGUAGES } from '../../lib/voice/clone-options'
import { translateVoiceAccent } from '../../lib/voice/voice-library-labels'

interface CloneLabelFieldsProps {
  language: string
  onLanguageChange: (value: string) => void
  gender: string
  onGenderChange: (value: string) => void
  accent: string
  onAccentChange: (value: string) => void
  className?: string
}

function languageLabel(code: string, fallback: string, locale: string) {
  try {
    return (
      new Intl.DisplayNames([locale], { type: 'language' }).of(code) || fallback
    )
  } catch {
    return fallback
  }
}

export function CloneLabelFields(props: CloneLabelFieldsProps) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language) ?? 'en'
  const languageItems = CLONE_LANGUAGES.map((item) => ({
    value: item.value,
    label: languageLabel(item.code, item.value, locale),
  }))
  const accentItems = [
    { value: 'none', label: t('No accent') },
    ...CLONE_ACCENTS.map((token) => ({
      value: token,
      label: translateVoiceAccent(token, t),
    })),
  ]

  return (
    <div className={cn('grid gap-3 sm:grid-cols-3', props.className)}>
      <div className='min-w-0 space-y-2'>
        <Label>{t('Language')}</Label>
        <Select
          items={languageItems}
          value={props.language}
          onValueChange={(value) => value && props.onLanguageChange(value)}
        >
          <SelectTrigger className='w-full' aria-label={t('Language')}>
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
      <div className='min-w-0 space-y-2'>
        <Label>{t('Gender')}</Label>
        <Select
          items={[
            { value: 'Female', label: t('Female') },
            { value: 'Male', label: t('Male') },
          ]}
          value={props.gender}
          onValueChange={(value) => value && props.onGenderChange(value)}
        >
          <SelectTrigger className='w-full' aria-label={t('Gender')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value='Female'>{t('Female')}</SelectItem>
            <SelectItem value='Male'>{t('Male')}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className='min-w-0 space-y-2'>
        <Label>{t('Accent')}</Label>
        <Select
          items={accentItems}
          value={props.accent}
          onValueChange={(value) => value && props.onAccentChange(value)}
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
      </div>
    </div>
  )
}
