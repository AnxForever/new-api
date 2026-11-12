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
import { Loader2, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { SectionPageLayout } from '@/components/layout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

import { listSupportTickets } from './api'
import { TicketDrawer } from './components/ticket-drawer'
import { TicketTable } from './components/ticket-table'
import type { SupportTicket, SupportTicketStatus } from './types'

const PAGE_SIZE = 20

const STATUS_FILTERS: Array<{ value: SupportTicketStatus | ''; label: string }> =
  [
    { value: 'open', label: 'Open' },
    { value: 'resolved', label: 'Resolved' },
    { value: '', label: 'All' },
  ]

export function SupportInbox() {
  const { t } = useTranslation()
  const [status, setStatus] = useState<SupportTicketStatus | ''>('open')
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<SupportTicket | null>(null)

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['support-inbox-tickets', status, page, PAGE_SIZE],
    queryFn: () => listSupportTickets({ status, page, pageSize: PAGE_SIZE }),
    placeholderData: (previousData) => previousData,
  })

  const tickets = data?.items ?? []
  const total = data?.total ?? 0
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))

  const changeStatus = (next: SupportTicketStatus | '') => {
    setStatus(next)
    setPage(1)
  }

  const errorMessage =
    error instanceof Error && error.message
      ? error.message
      : t('Failed to load support tickets')
  const emptyMessage =
    status === 'open'
      ? t('No open tickets. All caught up.')
      : t('No tickets found.')

  return (
    <>
      <SectionPageLayout>
        <SectionPageLayout.Title>{t('Support inbox')}</SectionPageLayout.Title>
        <SectionPageLayout.Actions>
          <div className='flex items-center gap-1'>
            {STATUS_FILTERS.map((filter) => (
              <Button
                key={filter.value || 'all'}
                type='button'
                size='sm'
                variant={status === filter.value ? 'secondary' : 'ghost'}
                className='h-8'
                onClick={() => changeStatus(filter.value)}
              >
                {t(filter.label)}
              </Button>
            ))}
            <Button
              type='button'
              size='sm'
              variant='ghost'
              className='h-8'
              onClick={() => void refetch()}
              disabled={isFetching}
              aria-label={t('Refresh')}
            >
              {isFetching ? (
                <Loader2 className='size-3.5 animate-spin' />
              ) : (
                <RefreshCw className='size-3.5' />
              )}
            </Button>
          </div>
        </SectionPageLayout.Actions>
        <SectionPageLayout.Content>
          <div className='flex h-full min-h-0 flex-col gap-3'>
            {isError && (
              <Alert variant='destructive'>
                <AlertDescription className='flex flex-wrap items-center gap-3'>
                  <span>{errorMessage}</span>
                  <Button
                    type='button'
                    size='sm'
                    variant='outline'
                    onClick={() => void refetch()}
                  >
                    {t('Retry')}
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            {!isError && isLoading && (
              <div className='flex flex-col gap-2'>
                {Array.from({ length: 5 }, (_, index) => (
                  <Skeleton key={index} className='h-12 w-full' />
                ))}
              </div>
            )}
            {!isError && !isLoading && tickets.length === 0 && (
              <div className='text-muted-foreground rounded-xl border border-dashed py-20 text-center text-sm'>
                {emptyMessage}
              </div>
            )}
            {!isError && !isLoading && tickets.length > 0 && (
              <div className='min-h-0 flex-1 overflow-auto rounded-lg border'>
                <TicketTable tickets={tickets} onSelect={setSelected} />
              </div>
            )}

            {total > PAGE_SIZE && (
              <div className='text-muted-foreground flex items-center justify-end gap-2 text-sm'>
                <span>
                  {t('Page {{page}} of {{pages}}', {
                    page,
                    pages: pageCount,
                  })}
                </span>
                <Button
                  type='button'
                  size='sm'
                  variant='outline'
                  onClick={() => setPage((current) => Math.max(1, current - 1))}
                  disabled={page <= 1 || isFetching}
                >
                  {t('Previous')}
                </Button>
                <Button
                  type='button'
                  size='sm'
                  variant='outline'
                  onClick={() =>
                    setPage((current) => Math.min(pageCount, current + 1))
                  }
                  disabled={page >= pageCount || isFetching}
                >
                  {t('Next')}
                </Button>
              </div>
            )}
          </div>
        </SectionPageLayout.Content>
      </SectionPageLayout>

      <TicketDrawer
        ticket={selected}
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null)
        }}
        onResolved={() => {
          setSelected(null)
          void refetch()
        }}
      />
    </>
  )
}
