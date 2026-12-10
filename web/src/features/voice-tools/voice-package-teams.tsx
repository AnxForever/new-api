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
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { formatQuota, formatTimestampToDate } from '@/lib/format'

import { getVoicePackageTeams } from './api'
import type { AdminVoiceTeam } from './types'

const PAGE_SIZE = 20

const STATUS_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'forming', label: 'Waiting for friends' },
  { value: 'provisioning', label: 'Preparing your account' },
  { value: 'queued', label: 'Next period paid' },
  { value: 'active', label: 'In use' },
  { value: 'expired', label: 'Ended' },
  { value: 'refunded', label: 'Refunded' },
] as const

/** Every voice package team, newest first, for support and reconciliation. */
export function VoicePackageTeamsPanel() {
  const { t } = useTranslation()
  const [status, setStatus] = useState('all')
  const [page, setPage] = useState(1)
  const teams = useQuery({
    queryKey: ['voice-tools', 'voice-package-teams', status, page],
    queryFn: () =>
      getVoicePackageTeams({
        status: status === 'all' ? '' : status,
        page,
        pageSize: PAGE_SIZE,
      }),
    placeholderData: keepPreviousData,
  })
  const statusItems = STATUS_OPTIONS.map((option) => ({
    value: option.value,
    label: t(option.label),
  }))
  const pages = Math.max(1, Math.ceil((teams.data?.total ?? 0) / PAGE_SIZE))
  const periodText = (item: AdminVoiceTeam) => {
    if (item.team.status === 'queued') {
      return t('Starts {{date}}', {
        date: formatTimestampToDate(item.next_start_time ?? 0),
      })
    }
    if (item.team.start_time) {
      return `${formatTimestampToDate(item.team.start_time)} - ${formatTimestampToDate(item.team.end_time)}`
    }
    return t('Open until {{date}}', {
      date: formatTimestampToDate(item.team.form_deadline),
    })
  }

  const body = () => {
    if (teams.isPending) return <LoadingState />
    if (teams.isError) {
      return <ErrorState onRetry={() => void teams.refetch()} />
    }
    if (teams.data.items.length === 0) {
      return (
        <p className='text-muted-foreground text-sm'>
          {t('No voice package teams yet.')}
        </p>
      )
    }
    return (
      <div className='overflow-x-auto rounded-lg border'>
        <table className='w-full text-sm'>
          <thead className='bg-muted/50 text-left'>
            <tr>
              <th className='p-2'>{t('Team')}</th>
              <th className='p-2'>{t('Status')}</th>
              <th className='p-2'>{t('Members')}</th>
              <th className='p-2'>{t('Share')}</th>
              <th className='p-2'>{t('Account')}</th>
              <th className='p-2'>{t('Period')}</th>
            </tr>
          </thead>
          <tbody>
            {teams.data.items.map((item) => (
              <tr key={item.team.id} className='border-t align-top'>
                <td className='p-2'>
                  <div className='font-medium'>#{item.team.id}</div>
                  <div className='text-muted-foreground text-xs'>
                    {t('Leader: user {{id}}', { id: item.team.leader_id })}
                  </div>
                  {item.team.previous_team_id ? (
                    <div className='text-muted-foreground text-xs'>
                      {t('Renewal of team {{id}}', {
                        id: item.team.previous_team_id,
                      })}
                    </div>
                  ) : null}
                  {item.team.settled_at ? (
                    <div className='text-muted-foreground text-xs'>
                      {t('Settled {{date}}', {
                        date: formatTimestampToDate(item.team.settled_at),
                      })}
                    </div>
                  ) : null}
                </td>
                <td className='p-2'>
                  <Badge variant='outline'>
                    {t(
                      STATUS_OPTIONS.find(
                        (option) => option.value === item.team.status
                      )?.label ?? item.team.status
                    )}
                  </Badge>
                </td>
                <td className='p-2'>
                  <div className='tabular-nums'>
                    {item.members.length}/{item.team.size}
                  </div>
                  {item.members.map((member) => (
                    <div
                      key={member.id}
                      className='text-muted-foreground text-xs'
                    >
                      {member.refunded_at
                        ? t('user {{id}}, refunded', { id: member.user_id })
                        : t('user {{id}}', { id: member.user_id })}
                    </div>
                  ))}
                </td>
                <td className='p-2 tabular-nums'>
                  {formatQuota(item.team.share_quota)}
                </td>
                <td className='p-2 font-mono text-xs'>
                  {item.team.key_id || '-'}
                </td>
                <td className='p-2 text-xs'>{periodText(item)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className='flex flex-wrap items-center gap-2'>
          {t('Voice package teams')}
          <Select
            value={status}
            onValueChange={(value) => {
              if (!value) return
              setStatus(value)
              setPage(1)
            }}
            items={statusItems}
          >
            <SelectTrigger
              aria-label={t('Status')}
              className='ms-auto min-w-32'
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {statusItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </CardTitle>
        <CardDescription>
          {t(
            'Who bought a voice package, who joined each team, and which account it holds.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        {body()}
        {pages > 1 ? (
          <div className='flex items-center justify-end gap-2 text-sm'>
            <Button
              size='sm'
              variant='outline'
              disabled={page <= 1}
              onClick={() => setPage(page - 1)}
            >
              {t('Previous')}
            </Button>
            <span className='tabular-nums'>
              {page}/{pages}
            </span>
            <Button
              size='sm'
              variant='outline'
              disabled={page >= pages}
              onClick={() => setPage(page + 1)}
            >
              {t('Next')}
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}
