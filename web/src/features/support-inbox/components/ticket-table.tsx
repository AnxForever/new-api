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

import { Badge } from '@/components/ui/badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatTimestamp } from '@/lib/format'
import { truncateText } from '@/lib/utils'

import { parseTicketAttachments, type SupportTicket } from '../types'

type TicketTableProps = {
  tickets: SupportTicket[]
  onSelect: (ticket: SupportTicket) => void
}

function questionSummary(question: string): string {
  return truncateText(question.replaceAll(/\s+/g, ' ').trim(), 100)
}

export function TicketTable({ tickets, onSelect }: TicketTableProps) {
  const { t } = useTranslation()

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t('Time')}</TableHead>
          <TableHead>{t('User ID')}</TableHead>
          <TableHead className='w-full'>{t('Question')}</TableHead>
          <TableHead>{t('Screenshots')}</TableHead>
          <TableHead>{t('Status')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {tickets.map((ticket) => {
          const attachments = parseTicketAttachments(ticket.attachments)
          const summary = questionSummary(ticket.question)
          return (
            <TableRow
              key={ticket.id}
              tabIndex={0}
              aria-label={summary || t('Support ticket')}
              className='cursor-pointer'
              onClick={() => onSelect(ticket)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onSelect(ticket)
                }
              }}
            >
              <TableCell className='text-muted-foreground text-xs'>
                {formatTimestamp(ticket.created_at)}
              </TableCell>
              <TableCell>{ticket.user_id}</TableCell>
              <TableCell className='max-w-0'>
                <span className='block truncate' title={summary}>
                  {summary || t('No question provided.')}
                </span>
              </TableCell>
              <TableCell>{attachments.length}</TableCell>
              <TableCell>
                <Badge
                  variant={ticket.status === 'open' ? 'warning' : 'secondary'}
                >
                  {ticket.status === 'open' ? t('Open') : t('Resolved')}
                </Badge>
              </TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}
