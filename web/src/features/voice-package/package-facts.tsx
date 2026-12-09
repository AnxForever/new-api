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
import { AudioLines, Mic } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { toIntlLocale } from '@/i18n/languages'
import { formatCompactNumber } from '@/lib/format'

type VoicePackageFactsProps = {
  chars: number
  cloneSlots: number
}

/** What one share holds: characters and dedicated official voice slots. */
export function VoicePackageFacts(props: VoicePackageFactsProps) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)

  return (
    <ul className='space-y-1.5 text-sm'>
      <li className='flex items-center gap-2'>
        <AudioLines
          aria-hidden='true'
          className='text-muted-foreground size-4'
        />
        {t('{{chars}} characters of speech', {
          chars: formatCompactNumber(props.chars, locale),
        })}
      </li>
      <li className='flex items-center gap-2'>
        <Mic aria-hidden='true' className='text-muted-foreground size-4' />
        {t('{{slots}} dedicated official voice slots', {
          slots: props.cloneSlots,
        })}
      </li>
    </ul>
  )
}
