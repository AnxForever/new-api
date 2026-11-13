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

import {
  SideDrawerSection,
  sideDrawerContentClassName,
  sideDrawerFooterClassName,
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
import { formatTimestamp } from '@/lib/format'

import { parseStringList, type AssistantTranscript } from '../types'

import { finishReasonLabel } from './transcript-labels'
import { VerdictBadge } from './transcript-table'

type TranscriptDrawerProps = {
  transcript: AssistantTranscript | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onFilterConversation: (conversationId: string) => void
}

function MetaRow(props: { label: string; children: React.ReactNode }) {
  return (
    <div className='flex flex-wrap items-baseline gap-2 text-sm'>
      <span className='text-muted-foreground min-w-28'>{props.label}</span>
      <span className='min-w-0 break-all'>{props.children}</span>
    </div>
  )
}

export function TranscriptDrawer({
  transcript,
  open,
  onOpenChange,
  onFilterConversation,
}: TranscriptDrawerProps) {
  const { t } = useTranslation()
  const sources = transcript ? parseStringList(transcript.sources) : []
  const tools = transcript ? parseStringList(transcript.tools) : []
  const verdict = transcript?.feedback_verdict

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className={sideDrawerContentClassName('sm:max-w-[640px]')}>
        <SheetHeader className={sideDrawerHeaderClassName()}>
          <SheetTitle>{t('Conversation record')}</SheetTitle>
          <SheetDescription>
            {transcript?.username
              ? `${transcript.username} (#${transcript.user_id})`
              : `#${transcript?.user_id ?? '-'}`}{' '}
            · {formatTimestamp(transcript?.created_at ?? 0)}
          </SheetDescription>
        </SheetHeader>
        <div className={sideDrawerFormClassName()}>
          <SideDrawerSection>
            <h3 className='text-sm font-semibold'>{t('Question')}</h3>
            <p className='text-sm break-words whitespace-pre-wrap'>
              {transcript?.question || '-'}
            </p>
          </SideDrawerSection>

          <SideDrawerSection>
            <h3 className='text-sm font-semibold'>{t('Answer')}</h3>
            <p className='text-sm break-words whitespace-pre-wrap'>
              {transcript?.answer || '-'}
            </p>
          </SideDrawerSection>

          {sources.length > 0 && (
            <SideDrawerSection>
              <h3 className='text-sm font-semibold'>{t('Sources')}</h3>
              <div className='flex flex-wrap gap-2'>
                {sources.map((source) => (
                  <Badge key={source} variant='outline'>
                    {source}
                  </Badge>
                ))}
              </div>
            </SideDrawerSection>
          )}

          {tools.length > 0 && (
            <SideDrawerSection>
              <h3 className='text-sm font-semibold'>{t('Tools')}</h3>
              <div className='flex flex-wrap gap-2'>
                {tools.map((tool) => (
                  <Badge key={tool} variant='secondary'>
                    {tool}
                  </Badge>
                ))}
              </div>
            </SideDrawerSection>
          )}

          <SideDrawerSection>
            <h3 className='text-sm font-semibold'>{t('Details')}</h3>
            <div className='flex flex-col gap-2'>
              <MetaRow label={t('Conversation ID')}>
                {transcript?.conversation_id || '-'}
              </MetaRow>
              <MetaRow label={t('Turn ID')}>
                {transcript?.turn_id || '-'}
              </MetaRow>
              <MetaRow label={t('Finish reason')}>
                {finishReasonLabel(transcript?.finish_reason ?? '', t)}
              </MetaRow>
              <MetaRow label={t('Latency')}>
                {typeof transcript?.latency_ms === 'number'
                  ? `${transcript.latency_ms} ms`
                  : '-'}
              </MetaRow>
              <MetaRow label={t('Verdict')}>
                <VerdictBadge verdict={verdict ?? ''} />
              </MetaRow>
            </div>
          </SideDrawerSection>
        </div>
        {transcript?.conversation_id && (
          <div className={sideDrawerFooterClassName()}>
            <Button
              type='button'
              variant='outline'
              onClick={() =>
                onFilterConversation(transcript.conversation_id)
              }
            >
              {t('View this conversation')}
            </Button>
          </div>
        )}
      </SheetContent>
    </Sheet>
  )
}
