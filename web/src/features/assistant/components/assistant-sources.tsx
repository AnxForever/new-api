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
import { ChevronDown } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import {
  Source,
  Sources,
  SourcesContent,
  SourcesTrigger,
} from '@/components/ai-elements/sources'
import { toIntlLocale } from '@/i18n/languages'
import { formatDateTimeStr, formatNumber } from '@/lib/format'

import { parseAssistantSources } from '../lib/sources'
import type { AssistantSource } from '../types'

export function AssistantSources(props: {
  sources?: readonly AssistantSource[]
}) {
  const { t, i18n } = useTranslation()
  const sources = parseAssistantSources({ sources: props.sources })
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  if (!sources.length) return null
  return (
    <Sources className='mt-3 mb-0'>
      <SourcesTrigger count={sources.length} className='max-w-full text-left'>
        <span>
          {t('Reference materials')} · {formatNumber(sources.length, locale)}
        </span>
        <ChevronDown className='size-3.5 shrink-0' aria-hidden='true' />
      </SourcesTrigger>
      <SourcesContent className='w-full min-w-0'>
        <p className='text-muted-foreground'>
          {t('Provided to the assistant as reference material')}
        </p>
        <ul className='space-y-3'>
          {sources.map((source) => (
            <li key={source.id} className='min-w-0 space-y-1'>
              {source.url ? (
                <Source
                  href={source.url}
                  title={source.title}
                  rel='noopener noreferrer'
                  className='flex min-w-0 items-center gap-2 font-medium underline underline-offset-2'
                >
                  <span className='min-w-0 break-words'>{source.title}</span>
                </Source>
              ) : (
                <span className='font-medium break-words'>{source.title}</span>
              )}
              <p className='text-muted-foreground'>
                {t('Version {{version}}', {
                  version: formatNumber(source.revision, locale),
                })}
                {' · '}
                <time dateTime={source.reviewed_at}>
                  {t('Reviewed {{date}}', {
                    date: formatDateTimeStr(new Date(source.reviewed_at)),
                  })}
                </time>
              </p>
            </li>
          ))}
        </ul>
      </SourcesContent>
    </Sources>
  )
}
