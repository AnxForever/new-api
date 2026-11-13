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

import type { AssistantTranscript } from '../types'

import { finishReasonLabel } from './transcript-labels'

export function VerdictBadge(props: { verdict: string }) {
  const { t } = useTranslation()
  if (props.verdict === 'solved') {
    return <Badge variant='secondary'>{t('Solved')}</Badge>
  }
  if (props.verdict === 'unsolved') {
    return <Badge variant='warning'>{t('Unsolved')}</Badge>
  }
  return <Badge variant='outline'>{t('Unrated')}</Badge>
}

type TranscriptTableProps = {
  transcripts: AssistantTranscript[]
  onSelect: (transcript: AssistantTranscript) => void
}

function preview(text: string): string {
  return truncateText(text.replaceAll(/\s+/g, ' ').trim(), 80)
}

export function TranscriptTable({
  transcripts,
  onSelect,
}: TranscriptTableProps) {
  const { t } = useTranslation()

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t('Time')}</TableHead>
          <TableHead>{t('User')}</TableHead>
          <TableHead className='w-full'>{t('Question')}</TableHead>
          <TableHead className='w-full'>{t('Answer')}</TableHead>
          <TableHead>{t('Finish reason')}</TableHead>
          <TableHead>{t('Verdict')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {transcripts.map((transcript) => {
          const question = preview(transcript.question)
          const answer = preview(transcript.answer)
          const userLabel = transcript.username
            ? `${transcript.username} (#${transcript.user_id})`
            : `#${transcript.user_id}`
          return (
            <TableRow
              key={transcript.id}
              tabIndex={0}
              aria-label={question || t('Conversation record')}
              className='cursor-pointer'
              onClick={() => onSelect(transcript)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onSelect(transcript)
                }
              }}
            >
              <TableCell className='text-muted-foreground text-xs'>
                {formatTimestamp(transcript.created_at)}
              </TableCell>
              <TableCell className='whitespace-nowrap'>{userLabel}</TableCell>
              <TableCell className='max-w-0'>
                <span className='block truncate' title={question}>
                  {question || '-'}
                </span>
              </TableCell>
              <TableCell className='max-w-0'>
                <span className='block truncate' title={answer}>
                  {answer || '-'}
                </span>
              </TableCell>
              <TableCell className='whitespace-nowrap'>
                {finishReasonLabel(transcript.finish_reason, t)}
              </TableCell>
              <TableCell>
                <VerdictBadge verdict={transcript.feedback_verdict} />
              </TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}
