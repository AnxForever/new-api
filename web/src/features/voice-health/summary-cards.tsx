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

import { StatusBadge } from '@/components/status-badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber, formatTimestampToDate } from '@/lib/format'

import type { VoiceAccountReport } from './types'

export function VoiceHealthSummary(props: { report: VoiceAccountReport }) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const isFish = props.report.provider === 'fish'

  return (
    <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-4'>
      <Card>
        <CardHeader>
          <CardTitle className='text-muted-foreground text-sm'>
            {t('Official reachability')}
          </CardTitle>
          {props.report.provider ? (
            <p className='text-muted-foreground text-xs'>
              {t('Provider')}: {props.report.provider}
            </p>
          ) : null}
        </CardHeader>
        <CardContent className='space-y-1'>
          <StatusBadge
            variant={props.report.health.ok ? 'success' : 'danger'}
            copyable={false}
          >
            {props.report.health.ok ? t('Reachable') : t('Unreachable')}
          </StatusBadge>
          {props.report.health.detail ? (
            <p className='text-muted-foreground text-xs break-all'>
              {props.report.health.detail}
            </p>
          ) : null}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className='text-muted-foreground text-sm'>
            {isFish ? t('Fish shared pool') : t('Key pool')}
          </CardTitle>
        </CardHeader>
        <CardContent className='space-y-1'>
          <p className='text-2xl font-semibold tabular-nums'>
            {formatNumber(props.report.pool.available, locale)} /{' '}
            {formatNumber(props.report.pool.total, locale)}
          </p>
          <p className='text-muted-foreground text-xs'>
            {t('Resting')}: {formatNumber(props.report.pool.resting, locale)}
          </p>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className='text-muted-foreground text-sm'>
            {isFish ? t('Official clones') : t('Safety reserve')}
          </CardTitle>
        </CardHeader>
        <CardContent className='space-y-1'>
          <p className='text-2xl font-semibold tabular-nums'>
            {isFish
              ? formatNumber(props.report.clone_count ?? 0, locale)
              : formatNumber(props.report.reserve, locale)}
          </p>
          <p className='text-muted-foreground text-xs'>
            {isFish
              ? t('Clones active in the Fish shared pool.')
              : t(
                  'Characters held back from every credit check so routine calls cannot drain the official account.'
                )}
          </p>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className='text-muted-foreground text-sm'>
            {t('Checked at')}
          </CardTitle>
        </CardHeader>
        <CardContent className='text-sm'>
          {formatTimestampToDate(props.report.checked_at)}
        </CardContent>
      </Card>
    </div>
  )
}
