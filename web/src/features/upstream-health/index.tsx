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
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { StatusBadge } from '@/components/status-badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'

import { getUpstreamHealth } from './api'
import type { ModelHealth } from './types'

const STATUS_VARIANT: Record<
  string,
  'success' | 'warning' | 'danger' | 'neutral'
> = {
  green: 'success',
  yellow: 'warning',
  red: 'danger',
}

function statusLabel(status: string, t: (k: string) => string): string {
  switch (status) {
    case 'green':
      return t('Healthy')
    case 'yellow':
      return t('Degraded')
    case 'red':
      return t('Unhealthy')
    default:
      return t('No Data')
  }
}

function formatSyncTime(epochSeconds: number): string {
  if (!epochSeconds) return '-'
  return new Date(epochSeconds * 1000).toLocaleString()
}

function HealthTable({ models }: { models: ModelHealth[] }) {
  const { t } = useTranslation()
  return (
    <div className='overflow-x-auto rounded-md border'>
      <table className='w-full text-sm'>
        <thead>
          <tr className='bg-muted/50 text-muted-foreground border-b text-left'>
            <th className='px-4 py-2 font-medium'>{t('Model')}</th>
            <th className='px-4 py-2 font-medium'>{t('Status')}</th>
            <th className='px-4 py-2 font-medium'>{t('Success Rate')}</th>
            <th className='px-4 py-2 font-medium'>{t('Requests')}</th>
          </tr>
        </thead>
        <tbody>
          {models.map((m) => (
            <tr key={m.model} className='border-b last:border-0'>
              <td className='px-4 py-2 font-mono'>{m.model}</td>
              <td className='px-4 py-2'>
                <StatusBadge variant={STATUS_VARIANT[m.status] ?? 'neutral'}>
                  {statusLabel(m.status, t)}
                </StatusBadge>
              </td>
              <td className='px-4 py-2'>{m.success_rate.toFixed(2)}%</td>
              <td className='text-muted-foreground px-4 py-2'>
                {m.success_count} / {m.total_requests}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function UpstreamHealth() {
  const { t } = useTranslation()
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['upstream-health'],
    queryFn: getUpstreamHealth,
    refetchInterval: 60_000,
  })

  const health = data?.data

  let content: ReactNode = null
  if (isLoading) {
    content = <p className='text-muted-foreground text-sm'>{t('Loading...')}</p>
  } else if (isError) {
    content = (
      <p className='text-destructive text-sm'>
        {t('Failed to load model health')}:{' '}
        {error instanceof Error ? error.message : String(error)}
      </p>
    )
  } else if (health) {
    content = (
      <>
        <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-4'>
          <Card>
            <CardHeader>
              <CardTitle className='text-muted-foreground text-sm'>
                {t('Sync Status')}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <StatusBadge variant={health.enabled ? 'success' : 'neutral'}>
                {health.enabled ? t('Enabled') : t('Disabled')}
              </StatusBadge>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className='text-muted-foreground text-sm'>
                {t('Upstream')}
              </CardTitle>
            </CardHeader>
            <CardContent className='text-sm break-all'>
              {health.base_url || t('Not configured')}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className='text-muted-foreground text-sm'>
                {t('Group / Account')}
              </CardTitle>
            </CardHeader>
            <CardContent className='text-sm break-all'>
              {health.group || '-'} / {health.username || '-'}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className='text-muted-foreground text-sm'>
                {t('Last Sync')}
              </CardTitle>
            </CardHeader>
            <CardContent className='text-sm'>
              {formatSyncTime(health.snapshot?.synced_at ?? 0)}
            </CardContent>
          </Card>
        </div>

        {health.last_error ? (
          <p className='text-destructive text-sm'>
            {t('Last Error')}: {health.last_error}
          </p>
        ) : null}

        {health.snapshot?.models?.length ? (
          <HealthTable models={health.snapshot.models} />
        ) : (
          <p className='text-muted-foreground text-sm'>
            {t(
              'No health data yet. Enable and configure the sync to fetch model health from the upstream panel.'
            )}
          </p>
        )}
      </>
    )
  }

  return (
    <div className='flex flex-col gap-4 p-4'>
      <div>
        <h1 className='text-lg font-semibold'>{t('Upstream Model Health')}</h1>
        <p className='text-muted-foreground text-sm'>
          {t(
            'Model health data synced from the upstream provider panel. The sync session auto-renews with the stored account credentials and never expires.'
          )}
        </p>
      </div>
      {content}
    </div>
  )
}
