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
import { useTranslation } from 'react-i18next'

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { translateVoiceAccent } from '@/features/playground/lib/voice/voice-library-labels'
import { toIntlLocale } from '@/i18n/languages'
import { cn } from '@/lib/utils'

import { CLONE_ACCENTS, CLONE_LANGUAGES } from '../constants'

export interface CloneQuotaLeft {
  slots: number
  edits: number
  clones: number
  ops: number
}

interface CloneDetailsPanelProps {
  wizard?: boolean
  name: string
  onNameChange: (value: string) => void
  language: string
  onLanguageChange: (value: string) => void
  gender: string
  onGenderChange: (value: string) => void
  accent: string
  onAccentChange: (value: string) => void
  visibility: 'public' | 'private'
  onVisibilityChange: (value: 'public' | 'private') => void
}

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

export function CloneDetailsPanel(props: CloneDetailsPanelProps) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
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

  const description = t(
    'The name and labels are display metadata. They do not change how the voice sounds.'
  )

  const fields = (
    <>
      <div className='space-y-2'>
        <Label htmlFor='clone-name'>{t('Voice name')}</Label>
        <Input
          id='clone-name'
          maxLength={40}
          value={props.name}
          placeholder={t('e.g. My narrator')}
          onChange={(event) => props.onNameChange(event.target.value)}
        />
      </div>

      <div
        className={cn(
          'grid gap-3',
          props.wizard
            ? '@2xs/fields:grid-cols-2 @sm/fields:grid-cols-3'
            : 'sm:grid-cols-2'
        )}
      >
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
        <div
          className={cn(
            'min-w-0 space-y-2',
            props.wizard
              ? '@2xs/fields:col-span-2 @sm/fields:col-span-1'
              : 'mt-1 sm:col-span-2'
          )}
        >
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

      <div className='space-y-2'>
        <Label>{t('Who can use it?')}</Label>
        <Select
          items={[
            { value: 'private', label: t('Private — only me') },
            { value: 'public', label: t('Public — everyone on this site') },
          ]}
          value={props.visibility}
          onValueChange={(value) =>
            value && props.onVisibilityChange(value as 'public' | 'private')
          }
        >
          <SelectTrigger className='w-full' aria-label={t('Who can use it?')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value='private'>{t('Private — only me')}</SelectItem>
            <SelectItem value='public'>
              {t('Public — everyone on this site')}
            </SelectItem>
          </SelectContent>
        </Select>
        <p className='text-muted-foreground text-xs'>
          {props.visibility === 'private'
            ? t(
                'A private voice only appears in your own list and cannot be used by others.'
              )
            : t('A public voice can be used by every user of this site.')}
        </p>
      </div>
    </>
  )

  if (props.wizard) {
    return (
      <Card className='gap-0 py-0'>
        <CardHeader className='border-b px-5 py-5 sm:px-6'>
          <CardTitle>{t('Voice settings')}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        <CardContent className='@container/fields space-y-5 px-5 py-5 sm:px-6 sm:py-6'>
          {fields}
        </CardContent>
      </Card>
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('2. Voice details')}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className='space-y-4'>{fields}</CardContent>
    </Card>
  )
}
