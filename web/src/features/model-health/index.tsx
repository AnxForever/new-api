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
import { Info, RotateCw, Sparkles } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { PublicLayout } from '@/components/layout'
import { StatusBadge } from '@/components/status-badge'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'

import { getPublicModelHealth } from './api'
import type { HealthSlot, HealthStatus, ModelHealth } from './types'

const STATUS_VARIANT: Record<
  HealthStatus,
  'success' | 'warning' | 'danger' | 'neutral'
> = {
  green: 'success',
  yellow: 'warning',
  red: 'danger',
  empty: 'neutral',
}

const SLOT_COLOR: Record<HealthStatus, string> = {
  green: 'bg-success',
  yellow: 'bg-warning',
  red: 'bg-destructive',
  empty: 'bg-muted',
}

/** Healthiest first, so "available first" surfaces what a visitor can actually use. */
const STATUS_RANK: Record<HealthStatus, number> = {
  green: 0,
  yellow: 1,
  red: 2,
  empty: 3,
}

type SortMode = 'all' | 'available'

function statusLabel(status: HealthStatus, t: (k: string) => string): string {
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

/** `24h` / `6h` -> 24 / 6. Falls back to 24 so the time axis always has labels. */
function windowHours(window: string): number {
  const parsed = Number.parseInt(window, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 24
}

function formatTime(epochSeconds: number): string {
  if (!epochSeconds) return '-'
  return new Date(epochSeconds * 1000).toLocaleString()
}

function slotTitle(slot: HealthSlot, t: (k: string) => string): string {
  const start = new Date(slot.start_time * 1000).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  })
  const end = new Date(slot.end_time * 1000).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  })
  if (slot.total_requests <= 0) return `${start} - ${end}  ${t('No Data')}`
  return `${start} - ${end}  ${slot.success_rate.toFixed(2)}%  ${slot.success_count}/${slot.total_requests}`
}

function SlotTimeline({ model }: { model: ModelHealth }) {
  const { t } = useTranslation()
  return (
    <div className='flex h-7 items-stretch gap-[2px]'>
      {model.slots.map((slot) => (
        <div
          key={slot.slot}
          className={`min-w-0 flex-1 rounded-xs ${SLOT_COLOR[slot.status] ?? SLOT_COLOR.empty}`}
          title={slotTitle(slot, t)}
        />
      ))}
    </div>
  )
}

function ModelCard({ model, window }: { model: ModelHealth; window: string }) {
  const { t } = useTranslation()
  const hours = windowHours(window)
  return (
    <Card className='gap-3 p-4'>
      <div className='flex flex-wrap items-center gap-2'>
        <Sparkles className='text-muted-foreground size-4 shrink-0' />
        <span className='truncate font-medium'>{model.display_name}</span>
        <StatusBadge variant={STATUS_VARIANT[model.status] ?? 'neutral'}>
          {statusLabel(model.status, t)}
        </StatusBadge>
        <span className='text-muted-foreground ml-auto text-sm whitespace-nowrap'>
          <span className='text-foreground font-medium'>
            {model.success_rate.toFixed(2)}%
          </span>{' '}
          {t('Success Rate')} · {model.total_requests.toLocaleString()}{' '}
          {t('Requests')}
        </span>
      </div>
      <SlotTimeline model={model} />
      <div className='text-muted-foreground flex justify-between text-xs'>
        <span>{t('{{hours}}h ago', { hours })}</span>
        <span>{t('{{hours}}h ago', { hours: Math.round(hours / 2) })}</span>
        <span>{t('Now')}</span>
      </div>
    </Card>
  )
}

function Legend() {
  const { t } = useTranslation()
  const items: Array<[HealthStatus, string]> = [
    ['green', t('Healthy (85%+)')],
    ['yellow', t('Degraded (50%+)')],
    ['red', t('Unhealthy (below 50%)')],
    ['empty', t('No Data')],
  ]
  return (
    <div className='text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-2 text-xs'>
      {items.map(([status, label]) => (
        <span key={status} className='flex items-center gap-1.5'>
          <span className={`size-2.5 rounded-xs ${SLOT_COLOR[status]}`} />
          {label}
        </span>
      ))}
    </div>
  )
}

export function ModelHealthPage() {
  const { t } = useTranslation()
  const [groupIndex, setGroupIndex] = useState(0)
  const [sortMode, setSortMode] = useState<SortMode>('all')

  const { data, isLoading, isError, isFetching, refetch } = useQuery({
    queryKey: ['public-model-health'],
    queryFn: getPublicModelHealth,
    refetchInterval: 60_000,
  })

  const groups = data?.data?.groups ?? []
  const group = groups[groupIndex] ?? groups[0]
  // Anchor on `group` rather than the fallback array literal, which would be a
  // fresh reference on every render and defeat the memos below.
  const models = useMemo(() => group?.models ?? [], [group])

  const sortedModels = useMemo(() => {
    if (sortMode === 'all') return models
    return [...models].sort(
      (a, b) =>
        STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
        b.success_rate - a.success_rate
    )
  }, [models, sortMode])

  const totalRequests = useMemo(
    () => models.reduce((sum, m) => sum + m.total_requests, 0),
    [models]
  )

  let content = null
  if (isLoading) {
    content = <p className='text-muted-foreground text-sm'>{t('Loading...')}</p>
  } else if (isError) {
    content = (
      <p className='text-destructive text-sm'>
        {t('Failed to load model health')}
      </p>
    )
  } else if (!sortedModels.length) {
    content = <p className='text-muted-foreground text-sm'>{t('No Data')}</p>
  } else {
    content = (
      <>
        <div className='grid gap-4 lg:grid-cols-2 xl:grid-cols-3'>
          {sortedModels.map((model) => (
            <ModelCard
              key={model.model}
              model={model}
              window={group?.window ?? ''}
            />
          ))}
        </div>
        <div className='flex flex-wrap items-center justify-between gap-2'>
          <Legend />
          <span className='text-muted-foreground text-xs'>
            {t('Last Sync')}: {formatTime(group?.synced_at ?? 0)}
          </span>
        </div>
      </>
    )
  }

  return (
    <PublicLayout>
      {/* Same max width as the pricing page: 48 slots per card need the room. */}
      <div className='mx-auto flex w-full max-w-[1800px] flex-col gap-4 px-3 py-8 sm:px-6 xl:px-8'>
        <div className='flex flex-wrap items-center gap-2'>
          <h1 className='text-lg font-semibold'>{t('Model Health')}</h1>
          {group?.window ? (
            <Badge variant='secondary'>{group.window}</Badge>
          ) : null}
          <Badge variant='outline'>{t('Experimental')}</Badge>
          {sortedModels.length ? (
            <span className='text-muted-foreground text-sm'>
              {t('Monitoring {{models}} models · {{requests}} requests', {
                models: sortedModels.length,
                requests: totalRequests.toLocaleString(),
              })}
            </span>
          ) : null}
          <Button
            variant='outline'
            size='icon'
            className='ml-auto'
            onClick={() => void refetch()}
            aria-label={t('Refresh')}
          >
            <RotateCw className={isFetching ? 'animate-spin' : undefined} />
          </Button>
        </div>

        <div className='flex flex-wrap items-center gap-2'>
          {groups.length > 1 ? (
            <NativeSelect
              size='sm'
              value={groupIndex}
              onChange={(e) => setGroupIndex(Number(e.target.value))}
              aria-label={t('Group')}
            >
              {groups.map((g, index) => (
                <NativeSelectOption key={g.name} value={index}>
                  {g.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          ) : null}
          <ToggleGroup
            size='sm'
            variant='outline'
            value={[sortMode]}
            onValueChange={(value) => {
              const next = value[0]
              if (next) setSortMode(next as SortMode)
            }}
          >
            <ToggleGroupItem value='all'>{t('All models')}</ToggleGroupItem>
            <ToggleGroupItem value='available'>
              {t('Available first')}
            </ToggleGroupItem>
          </ToggleGroup>
        </div>

        <div className='border-warning/40 bg-warning/10 text-muted-foreground flex items-start gap-2 rounded-lg border p-3 text-sm'>
          <Info className='text-warning mt-0.5 size-4 shrink-0' />
          <span>
            {t(
              'This feature is experimental. The figures are indicative only and the metrics or layout may change at any time.'
            )}
          </span>
        </div>

        {content}
      </div>
    </PublicLayout>
  )
}
