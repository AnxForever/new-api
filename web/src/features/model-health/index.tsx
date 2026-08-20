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

import { PublicLayout } from '@/components/layout'
import { StatusBadge } from '@/components/status-badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'

import { getPublicModelHealth } from './api'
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

export function ModelHealthPage() {
  const { t } = useTranslation()
  const { data, isLoading, isError } = useQuery({
    queryKey: ['public-model-health'],
    queryFn: getPublicModelHealth,
    refetchInterval: 60_000,
  })

  const health = data?.data
  const models = health?.snapshot?.models ?? []

  let content: ReactNode = null
  if (isLoading) {
    content = <p className='text-muted-foreground text-sm'>{t('Loading...')}</p>
  } else if (isError) {
    content = (
      <p className='text-destructive text-sm'>
        {t('Failed to load model health')}
      </p>
    )
  } else if (models.length) {
    content = (
      <>
        <div className='grid gap-4 sm:grid-cols-2'>
          <Card>
            <CardHeader>
              <CardTitle className='text-muted-foreground text-sm'>
                {t('Last Sync')}
              </CardTitle>
            </CardHeader>
            <CardContent className='text-sm'>
              {formatSyncTime(health?.snapshot?.synced_at ?? 0)}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className='text-muted-foreground text-sm'>
                {t('Model')}
              </CardTitle>
            </CardHeader>
            <CardContent className='text-sm'>{models.length}</CardContent>
          </Card>
        </div>
        <HealthTable models={models} />
      </>
    )
  } else {
    content = <p className='text-muted-foreground text-sm'>{t('No Data')}</p>
  }

  return (
    <PublicLayout>
      <div className='mx-auto flex w-full max-w-5xl flex-col gap-4 px-4 py-8'>
        <div>
          <h1 className='text-lg font-semibold'>{t('Model Health')}</h1>
          <p className='text-muted-foreground text-sm'>
            {t('Real-time health status of the models served by this site.')}
          </p>
        </div>
        {content}
      </div>
    </PublicLayout>
  )
}
