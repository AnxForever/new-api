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
import { MessageSquare, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@/components/empty-state'
import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import { Button } from '@/components/ui/button'
import {
  Pagination,
  PaginationContent,
  PaginationItem,
} from '@/components/ui/pagination'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber, formatTimestamp } from '@/lib/format'

import { getMySupportTickets, type mySupportQueryKey } from '../api'
import { MySupportTicketStatus } from './my-support-ticket-detail'

const PAGE_SIZE = 10
const POLL_INTERVAL_MS = 15_000

type TicketViewProps = {
  queryPrefix: ReturnType<typeof mySupportQueryKey>
  visible: boolean
}

export function MySupportTicketList(
  props: TicketViewProps & { onSelect: (id: string) => void }
) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const [page, setPage] = useState(1)
  const query = useQuery({
    queryKey: [...props.queryPrefix, 'list', page],
    queryFn: ({ signal }) =>
      getMySupportTickets({ page, pageSize: PAGE_SIZE }, signal),
    enabled: props.visible,
    staleTime: 0,
    retry: false,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    refetchIntervalInBackground: false,
    refetchInterval: (current) =>
      props.visible &&
      current.state.data?.items.some((item) => item.status === 'open')
        ? POLL_INTERVAL_MS
        : false,
    meta: { errorToast: false },
  })
  const pages = Math.max(1, Math.ceil((query.data?.total ?? 0) / PAGE_SIZE))

  let content
  if (query.isPending) {
    content = (
      <div role='status'>
        <LoadingState
          className='min-h-36'
          message={t('Loading support requests…')}
        />
      </div>
    )
  } else if (query.isError && !query.data) {
    content = (
      <ErrorState
        className='min-h-36'
        title={t('Could not load your support requests.')}
        onRetry={() => void query.refetch()}
      />
    )
  } else if (!query.data?.items.length) {
    content = (
      <EmptyState
        className='min-h-36'
        icon={MessageSquare}
        title={t('No support requests yet')}
        description={t(
          'Requests sent to the site owner and their replies will appear here.'
        )}
      />
    )
  } else {
    content = (
      <ul className='space-y-2' aria-label={t('My support requests')}>
        {query.data.items.map((ticket) => (
          <li key={ticket.id}>
            <Button
              type='button'
              variant='outline'
              className='h-auto w-full flex-col items-stretch gap-2 p-3 text-left whitespace-normal'
              onClick={() => props.onSelect(ticket.id)}
            >
              <span className='flex flex-wrap items-center justify-between gap-2'>
                <MySupportTicketStatus status={ticket.status} />
                <span className='text-muted-foreground text-xs'>
                  {formatTimestamp(ticket.updated_at)}
                </span>
              </span>
              <span className='line-clamp-2 text-sm break-words'>
                {ticket.question}
              </span>
              <span className='text-muted-foreground text-xs break-all'>
                {t('Ticket number')}: {ticket.id}
              </span>
            </Button>
          </li>
        ))}
      </ul>
    )
  }

  return (
    <div className='min-w-0 space-y-3'>
      <div className='flex items-start justify-between gap-2'>
        <p className='text-muted-foreground text-xs'>
          {t(
            'Read the status and the site owner’s reply here, even after closing the chat.'
          )}
        </p>
        <Button
          type='button'
          size='icon-xs'
          variant='ghost'
          aria-label={t('Refresh support requests')}
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          <RefreshCw className='size-4' aria-hidden='true' />
        </Button>
      </div>
      {query.isError && query.data && (
        <p role='alert' className='text-destructive text-xs'>
          {t(
            'Could not refresh support requests. The last saved result is shown.'
          )}
        </p>
      )}
      {content}
      {pages > 1 && (
        <Pagination aria-label={t('Support request pages')}>
          <PaginationContent>
            <PaginationItem>
              <Button
                type='button'
                size='sm'
                variant='outline'
                disabled={page <= 1 || query.isFetching}
                onClick={() => setPage((value) => value - 1)}
              >
                {t('Previous')}
              </Button>
            </PaginationItem>
            <PaginationItem>
              <span className='px-2 text-xs' aria-live='polite'>
                {t('Page {{page}} of {{count}}', {
                  page: formatNumber(page, locale),
                  count: formatNumber(pages, locale),
                })}
              </span>
            </PaginationItem>
            <PaginationItem>
              <Button
                type='button'
                size='sm'
                variant='outline'
                disabled={page >= pages || query.isFetching}
                onClick={() => setPage((value) => value + 1)}
              >
                {t('Next')}
              </Button>
            </PaginationItem>
          </PaginationContent>
        </Pagination>
      )}
    </div>
  )
}
