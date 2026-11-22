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
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  SideDrawerSection,
  sideDrawerContentClassName,
  sideDrawerFormClassName,
  sideDrawerHeaderClassName,
} from '@/components/drawer-layout'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Textarea } from '@/components/ui/textarea'
import { formatTimestamp } from '@/lib/format'

import { buildKnowledgeDraft, resolveSupportTicket } from '../api'
import { OPEN_SUPPORT_TICKETS_QUERY_KEY } from '../open-ticket-badge'
import {
  parseTicketAttachments,
  parseTicketSources,
  type SupportTicket,
} from '../types'
import { TicketAttachment } from './ticket-attachment'

type TicketDrawerProps = {
  ticket: SupportTicket | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onResolved: () => void
}

type CopyState = 'idle' | 'copied' | 'error'

export function TicketDrawer({
  ticket,
  open,
  onOpenChange,
  onResolved,
}: TicketDrawerProps) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [resolution, setResolution] = useState('')
  const [copyState, setCopyState] = useState<CopyState>('idle')
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)

  useEffect(() => {
    setResolution(ticket?.resolution ?? '')
    setCopyState('idle')
    setPreviewIndex(null)
  }, [ticket?.id, ticket?.resolution])

  const resolveMutation = useMutation({
    mutationFn: async () => {
      if (!ticket) return
      await resolveSupportTicket(ticket.id, resolution.trim())
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: OPEN_SUPPORT_TICKETS_QUERY_KEY,
      })
      onResolved()
    },
  })

  const sources = parseTicketSources(ticket?.sources ?? '')
  const attachments = parseTicketAttachments(ticket?.attachments ?? '')
  const isResolved = ticket?.status === 'resolved'
  const canResolve =
    Boolean(ticket) &&
    !isResolved &&
    resolution.trim() !== '' &&
    !resolveMutation.isPending

  const handleCopyDraft = async () => {
    if (!ticket) return
    const draft = buildKnowledgeDraft(ticket, resolution)
    try {
      await navigator.clipboard.writeText(JSON.stringify(draft, null, 2))
      setCopyState('copied')
    } catch {
      setCopyState('error')
    }
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className={sideDrawerContentClassName('sm:max-w-[640px]')}>
        <SheetHeader className={sideDrawerHeaderClassName()}>
          <SheetTitle>{t('Support ticket')}</SheetTitle>
          <SheetDescription>
            {t('User ID')}: {ticket?.user_id ?? '-'} ·{' '}
            {formatTimestamp(ticket?.created_at ?? 0)}
          </SheetDescription>
        </SheetHeader>
        <div className={sideDrawerFormClassName()}>
          <SideDrawerSection>
            <h3 className='text-sm font-semibold'>{t('Question')}</h3>
            <p className='text-sm break-words whitespace-pre-wrap'>
              {ticket?.question || t('No question provided.')}
            </p>
          </SideDrawerSection>

          <SideDrawerSection>
            <h3 className='text-sm font-semibold'>{t('Answer snapshot')}</h3>
            {ticket?.answer_snapshot ? (
              <p className='text-sm break-words whitespace-pre-wrap'>
                {ticket.answer_snapshot}
              </p>
            ) : (
              <p className='text-muted-foreground text-sm'>
                {t('No answer snapshot was saved.')}
              </p>
            )}
          </SideDrawerSection>

          {sources.length > 0 && (
            <SideDrawerSection>
              <h3 className='text-sm font-semibold'>{t('Sources')}</h3>
              <ul className='flex flex-col gap-2'>
                {sources.map((source) => (
                  <li
                    key={source.id}
                    className='flex flex-wrap items-center gap-2'
                  >
                    <Badge variant='outline'>{source.id}</Badge>
                    <span className='text-sm'>{source.title}</span>
                  </li>
                ))}
              </ul>
            </SideDrawerSection>
          )}

          {attachments.length > 0 && (
            <SideDrawerSection>
              <h3 className='text-sm font-semibold'>{t('Screenshots')}</h3>
              <div className='grid grid-cols-3 gap-2'>
                {attachments.map((path, index) => (
                  <button
                    key={`${ticket?.id}-${path}`}
                    type='button'
                    className='bg-muted aspect-square cursor-zoom-in overflow-hidden rounded-md border'
                    onClick={() => setPreviewIndex(index)}
                    aria-label={t('View screenshot {{index}}', {
                      index: index + 1,
                    })}
                  >
                    <TicketAttachment
                      ticketId={ticket?.id ?? ''}
                      index={index}
                      className='h-full w-full object-cover'
                    />
                  </button>
                ))}
              </div>
            </SideDrawerSection>
          )}

          <SideDrawerSection>
            <label
              className='text-sm font-semibold'
              htmlFor='support-ticket-resolution'
            >
              {t('Reply to user')}
            </label>
            <p
              id='support-ticket-public-reply-note'
              className='text-muted-foreground text-xs'
            >
              {t(
                'This reply will be shown to the user who submitted this ticket. Do not include internal notes or credentials.'
              )}
            </p>
            <Textarea
              id='support-ticket-resolution'
              aria-describedby='support-ticket-public-reply-note'
              value={resolution}
              onChange={(event) => setResolution(event.target.value)}
              rows={5}
              disabled={resolveMutation.isPending || isResolved}
              placeholder={t('Write a reply the user can read.')}
            />
            {resolveMutation.isError && (
              <p className='text-destructive text-sm' role='alert'>
                {resolveMutation.error instanceof Error
                  ? resolveMutation.error.message
                  : t('Failed to resolve the ticket.')}
              </p>
            )}
            <div className='flex flex-wrap items-center gap-2'>
              {!isResolved && (
                <Button
                  type='button'
                  onClick={() => resolveMutation.mutate()}
                  disabled={!canResolve}
                >
                  {resolveMutation.isPending
                    ? t('Resolving...')
                    : t('Send reply and resolve')}
                </Button>
              )}
              <Button
                type='button'
                variant='outline'
                onClick={() => void handleCopyDraft()}
                disabled={!ticket}
              >
                {t('Copy knowledge draft')}
              </Button>
              {isResolved && <Badge variant='secondary'>{t('Resolved')}</Badge>}
            </div>
            {copyState === 'copied' && (
              <p className='text-muted-foreground text-sm' role='status'>
                {t('Draft copied to clipboard.')}
              </p>
            )}
            {copyState === 'error' && (
              <p className='text-destructive text-sm' role='alert'>
                {t('Could not copy the draft. Copy it manually.')}
              </p>
            )}
          </SideDrawerSection>
        </div>
      </SheetContent>

      {previewIndex !== null && ticket && (
        <div
          className='fixed inset-0 z-[60] flex cursor-zoom-out items-center justify-center bg-black/85 p-4'
          onClick={() => setPreviewIndex(null)}
        >
          <TicketAttachment
            ticketId={ticket.id}
            index={previewIndex}
            className='max-h-[92vh] max-w-full rounded-lg object-contain'
          />
        </div>
      )}
    </Sheet>
  )
}
