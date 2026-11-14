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
import { ArrowLeft, RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import { RichContent } from '@/components/rich-content'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { formatTimestamp } from '@/lib/format'

import { getMySupportTicket, type mySupportQueryKey } from '../api'
import type { MySupportTicket } from '../types'

const POLL_INTERVAL_MS = 15_000

export function MySupportTicketStatus(props: {
  status: MySupportTicket['status']
}) {
  const { t } = useTranslation()
  return (
    <Badge variant={props.status === 'resolved' ? 'secondary' : 'outline'}>
      {props.status === 'resolved' ? t('Replied') : t('Awaiting reply')}
    </Badge>
  )
}

export function MySupportTicketDetail(props: {
  queryPrefix: ReturnType<typeof mySupportQueryKey>
  visible: boolean
  ticketId: string
  onBack: () => void
}) {
  const { t } = useTranslation()
  const query = useQuery({
    queryKey: [...props.queryPrefix, 'detail', props.ticketId],
    queryFn: ({ signal }) => getMySupportTicket(props.ticketId, signal),
    enabled: props.visible,
    staleTime: 0,
    retry: false,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    refetchIntervalInBackground: false,
    refetchInterval: (current) =>
      props.visible && current.state.data?.status === 'open'
        ? POLL_INTERVAL_MS
        : false,
    meta: { errorToast: false },
  })
  const ticket = query.data

  return (
    <div className='min-w-0 space-y-4'>
      <div className='flex items-center justify-between gap-2'>
        <Button type='button' variant='ghost' size='sm' onClick={props.onBack}>
          <ArrowLeft className='size-4' aria-hidden='true' />
          {t('Back to support requests')}
        </Button>
        <Button
          type='button'
          variant='ghost'
          size='icon-xs'
          aria-label={t('Refresh ticket')}
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          <RefreshCw className='size-4' aria-hidden='true' />
        </Button>
      </div>
      {query.isPending && (
        <div role='status'>
          <LoadingState
            className='min-h-36'
            message={t('Loading support request…')}
          />
        </div>
      )}
      {query.isError && !ticket && (
        <ErrorState
          className='min-h-36'
          title={t('Could not load this support request.')}
          onRetry={() => void query.refetch()}
        />
      )}
      {query.isError && ticket && (
        <p role='alert' className='text-destructive text-xs'>
          {t('Could not refresh this request. The last saved reply is shown.')}
        </p>
      )}
      {ticket && (
        <>
          <div className='flex flex-wrap items-center justify-between gap-2'>
            <MySupportTicketStatus status={ticket.status} />
            <span className='text-muted-foreground text-xs'>
              {formatTimestamp(ticket.updated_at)}
            </span>
          </div>
          <div className='flex min-w-0 items-start gap-1 text-xs'>
            <span className='min-w-0 flex-1 break-all'>
              {t('Ticket number')}: {ticket.id}
            </span>
            <CopyButton
              value={ticket.id}
              aria-label={t('Copy ticket number')}
              className='size-6'
            />
          </div>
          <section className='space-y-2' aria-label={t('Your question')}>
            <h3 className='text-sm font-medium'>{t('Your question')}</h3>
            <p className='text-sm break-words whitespace-pre-wrap'>
              {ticket.question}
            </p>
            <p className='text-muted-foreground text-xs'>
              {t('Submitted at')}: {formatTimestamp(ticket.created_at)}
            </p>
          </section>
          <section
            className='bg-muted/30 min-w-0 space-y-2 rounded-lg border p-3'
            aria-label={t('Site owner reply')}
          >
            <h3 className='text-sm font-medium'>{t('Site owner reply')}</h3>
            {ticket.status === 'resolved' && ticket.resolution ? (
              <>
                <RichContent
                  mode='markdown'
                  content={ticket.resolution}
                  className='min-w-0 text-sm break-words'
                />
                <p className='text-muted-foreground text-xs'>
                  {formatTimestamp(ticket.resolved_at)}
                </p>
              </>
            ) : (
              <p className='text-muted-foreground text-sm'>
                {ticket.status === 'open'
                  ? t(
                      'Your request has been received. The site owner has not replied yet.'
                    )
                  : t(
                      'This request was marked resolved. No reply text is available.'
                    )}
              </p>
            )}
          </section>
        </>
      )}
    </div>
  )
}
