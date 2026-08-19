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
import type { ColumnDef } from '@tanstack/react-table'
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import { StatusBadge } from '@/components/status-badge'
import { TableId } from '@/components/table-id'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { formatQuota, formatTimestampToDate } from '@/lib/format'

import { INVITATION_CODE_STATUSES } from '../constants'
import type { InvitationCode } from '../types'
import { DataTableRowActions } from './data-table-row-actions'

export function useInvitationCodesColumns(): ColumnDef<InvitationCode>[] {
  const { t } = useTranslation()
  return [
    {
      accessorKey: 'id',
      header: t('ID'),
      meta: { mobileHidden: true },
      cell: ({ row }) => {
        return (
          <TableId value={row.getValue('id') as number} className='w-[60px]' />
        )
      },
      size: 80,
    },
    {
      accessorKey: 'code',
      header: t('Code'),
      meta: { mobileTitle: true },
      cell: ({ row }) => {
        const code = row.getValue('code') as string
        return (
          <div className='flex items-center gap-1'>
            <span className='font-mono text-sm'>{code}</span>
            <CopyButton
              value={code}
              tooltip={t('Copy code')}
              aria-label={t('Copy invitation code')}
            />
          </div>
        )
      },
      enableSorting: false,
      size: 240,
    },
    {
      accessorKey: 'status',
      header: t('Status'),
      meta: { mobileBadge: true },
      cell: ({ row }) => {
        const statusConfig =
          INVITATION_CODE_STATUSES[row.getValue('status') as number]
        if (!statusConfig) {
          return null
        }
        return (
          <StatusBadge
            label={t(statusConfig.labelKey)}
            variant={statusConfig.variant}
            copyable={false}
            className='-ml-1.5'
          />
        )
      },
      size: 110,
    },
    {
      accessorKey: 'quota',
      header: t('Quota'),
      cell: ({ row }) => {
        return (
          <StatusBadge
            label={formatQuota(row.getValue('quota') as number)}
            variant='neutral'
            copyable={false}
            className='-ml-1.5'
          />
        )
      },
      size: 120,
    },
    {
      accessorKey: 'remark',
      header: t('Remark'),
      meta: { mobileHidden: true },
      cell: ({ row }) => {
        const remark = (row.getValue('remark') as string)?.trim()
        if (!remark) {
          return <span className='text-muted-foreground text-sm'>-</span>
        }
        return (
          <span className='block max-w-[200px] truncate text-sm' title={remark}>
            {remark}
          </span>
        )
      },
      enableSorting: false,
      size: 160,
    },
    {
      accessorKey: 'usable_groups',
      header: t('Usable Groups'),
      meta: { mobileHidden: true },
      cell: ({ row }) => {
        const raw = (
          row.getValue('usable_groups') as string | undefined
        )?.trim()
        const groups = raw
          ? raw
              .split(',')
              .map((group) => group.trim())
              .filter(Boolean)
          : []
        if (groups.length === 0) {
          return <span className='text-muted-foreground text-sm'>-</span>
        }
        return (
          <div className='flex max-w-[220px] flex-wrap gap-1'>
            {groups.map((group) => (
              <StatusBadge
                key={group}
                label={group}
                variant='neutral'
                copyable={false}
              />
            ))}
          </div>
        )
      },
      enableSorting: false,
      size: 200,
    },
    {
      accessorKey: 'created_at',
      header: t('Created'),
      meta: { mobileHidden: true },
      cell: ({ row }) => {
        return (
          <div className='min-w-[160px] font-mono text-sm'>
            {formatTimestampToDate(row.getValue('created_at') as number)}
          </div>
        )
      },
      size: 180,
    },
    {
      accessorKey: 'used_by',
      header: t('Used By'),
      meta: { mobileHidden: true },
      cell: ({ row }) => {
        const userId = row.getValue('used_by') as number
        const invitationCode = row.original

        if (userId === 0) {
          return <span className='text-muted-foreground text-sm'>-</span>
        }

        return (
          <Tooltip>
            <TooltipTrigger
              render={
                <StatusBadge
                  label={t('User {{id}}', { id: userId })}
                  variant='neutral'
                  copyable={false}
                  className='cursor-help'
                />
              }
            />
            <TooltipContent>
              <div className='space-y-1 text-xs'>
                <div>
                  {t('User ID:')} {userId}
                </div>
                {invitationCode.used_at > 0 && (
                  <div>
                    {t('Redeemed:')}{' '}
                    {formatTimestampToDate(invitationCode.used_at)}
                  </div>
                )}
              </div>
            </TooltipContent>
          </Tooltip>
        )
      },
      size: 140,
    },
    {
      id: 'actions',
      header: () => t('Actions'),
      cell: ({ row }) => <DataTableRowActions row={row} />,
      meta: { pinned: 'right' as const },
    },
  ]
}
