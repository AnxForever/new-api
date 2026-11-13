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
import { Loader2, RefreshCw, X } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { Skeleton } from '@/components/ui/skeleton'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { CompactDateTimeRangePicker } from '@/features/usage-logs/components/compact-date-time-range-picker'
import {
  LogsFilterField,
  LogsFilterInput,
} from '@/features/usage-logs/components/logs-filter-toolbar'

import { listAssistantTranscripts } from '../api'
import type {
  AssistantTranscript,
  AssistantTranscriptFilters,
  TranscriptVerdict,
} from '../types'

import { TranscriptDrawer } from './transcript-drawer'
import { TranscriptTable } from './transcript-table'

const PAGE_SIZE = 20
const SEVEN_DAYS_SECONDS = 7 * 24 * 60 * 60

function defaultStartTimestamp(): number {
  return Math.floor(Date.now() / 1000) - SEVEN_DAYS_SECONDS
}

function toTimestamp(date?: Date): number | undefined {
  return date ? Math.floor(date.getTime() / 1000) : undefined
}

export function TranscriptsPanel() {
  const { t } = useTranslation()
  const [keyword, setKeyword] = useState('')
  const [userIdInput, setUserIdInput] = useState('')
  const [verdict, setVerdict] = useState<TranscriptVerdict>('')
  const [finishReason, setFinishReason] = useState('')
  const [startTimestamp, setStartTimestamp] = useState<number | undefined>(
    defaultStartTimestamp
  )
  const [endTimestamp, setEndTimestamp] = useState<number | undefined>()

  const [filters, setFilters] = useState<AssistantTranscriptFilters>(() => ({
    startTimestamp: defaultStartTimestamp(),
  }))
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<AssistantTranscript | null>(null)

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['support-inbox-transcripts', filters, page, PAGE_SIZE],
    queryFn: () =>
      listAssistantTranscripts({ page, pageSize: PAGE_SIZE, filters }),
    placeholderData: (previousData) => previousData,
  })

  const transcripts = data?.items ?? []
  const total = data?.total ?? 0
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))

  const applyFilters = () => {
    const userId = Number.parseInt(userIdInput.trim(), 10)
    setFilters({
      keyword: keyword.trim() || undefined,
      userId: Number.isFinite(userId) && userId > 0 ? userId : undefined,
      verdict: verdict || undefined,
      finishReason: finishReason || undefined,
      startTimestamp,
      endTimestamp,
    })
    setPage(1)
  }

  const resetFilters = () => {
    const start = defaultStartTimestamp()
    setKeyword('')
    setUserIdInput('')
    setVerdict('')
    setFinishReason('')
    setStartTimestamp(start)
    setEndTimestamp(undefined)
    setFilters({ startTimestamp: start })
    setPage(1)
  }

  const filterConversation = (conversationId: string) => {
    setFilters((current) => ({ ...current, conversationId }))
    setPage(1)
    setSelected(null)
  }

  const errorMessage =
    error instanceof Error && error.message
      ? error.message
      : t('Failed to load conversation records')

  return (
    <>
      <div className='flex flex-wrap items-end gap-2'>
        <LogsFilterField wide>
          <CompactDateTimeRangePicker
            start={
              startTimestamp ? new Date(startTimestamp * 1000) : undefined
            }
            end={endTimestamp ? new Date(endTimestamp * 1000) : undefined}
            allTime={!startTimestamp && !endTimestamp}
            onChange={({ start, end }) => {
              setStartTimestamp(toTimestamp(start))
              setEndTimestamp(toTimestamp(end))
            }}
          />
        </LogsFilterField>
        <LogsFilterField>
          <LogsFilterInput
            value={userIdInput}
            inputMode='numeric'
            placeholder={t('User ID')}
            onChange={(event) => setUserIdInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') applyFilters()
            }}
          />
        </LogsFilterField>
        <LogsFilterField wide>
          <LogsFilterInput
            value={keyword}
            placeholder={t('Search question or answer')}
            onChange={(event) => setKeyword(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') applyFilters()
            }}
          />
        </LogsFilterField>
        <LogsFilterField>
          <Combobox
            options={[
              { value: '', label: t('All verdicts') },
              { value: 'solved', label: t('Solved') },
              { value: 'unsolved', label: t('Unsolved') },
              { value: 'none', label: t('Unrated') },
            ]}
            value={verdict}
            onValueChange={(value) =>
              setVerdict((value ?? '') as TranscriptVerdict)
            }
            aria-label={t('Verdict')}
            className='w-full'
          />
        </LogsFilterField>
        <LogsFilterField>
          <Combobox
            options={[
              { value: '', label: t('All reasons') },
              { value: 'stop', label: t('Completed') },
              { value: 'error', label: t('Failed') },
              { value: 'support_cooldown', label: t('Human handoff') },
              { value: 'confirmation', label: t('Confirmation') },
              { value: 'tool_round_limit', label: t('Tool limit') },
            ]}
            value={finishReason}
            onValueChange={(value) => setFinishReason(value ?? '')}
            aria-label={t('Finish reason')}
            className='w-full'
          />
        </LogsFilterField>
        <Button type='button' size='sm' className='h-8' onClick={applyFilters}>
          {t('Search')}
        </Button>
        <Button
          type='button'
          size='sm'
          variant='outline'
          className='h-8'
          onClick={resetFilters}
        >
          {t('Reset')}
        </Button>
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

      {filters.conversationId && (
        <div className='flex items-center gap-2'>
          <span className='text-muted-foreground text-xs'>
            {t('Filtered to one conversation')}
          </span>
          <Badge variant='outline'>{filters.conversationId}</Badge>
          <Button
            type='button'
            size='sm'
            variant='ghost'
            className='h-7 px-2'
            onClick={() => {
              setFilters((current) => {
                const next = { ...current }
                delete next.conversationId
                return next
              })
              setPage(1)
            }}
            aria-label={t('Clear conversation filter')}
          >
            <X className='size-3.5' />
          </Button>
        </div>
      )}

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
      {!isError && !isLoading && transcripts.length === 0 && (
        <div className='text-muted-foreground rounded-xl border border-dashed py-20 text-center text-sm'>
          {t('No conversation records found.')}
        </div>
      )}
      {!isError && !isLoading && transcripts.length > 0 && (
        <div className='min-h-0 flex-1 overflow-auto rounded-lg border'>
          <TranscriptTable
            transcripts={transcripts}
            onSelect={setSelected}
          />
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

      <TranscriptDrawer
        transcript={selected}
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null)
        }}
        onFilterConversation={filterConversation}
      />
    </>
  )
}
