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
import { useQueryClient } from '@tanstack/react-query'
import { BookOpen, Plus } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { StaticDataTable, StaticRowActions } from '@/components/data-table'
import { EmptyState } from '@/components/empty-state'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'
import { statusQueryOptions } from '@/lib/status-query'

import {
  importPublicFAQs,
  importVoiceHelpDrafts,
  knowledgeErrorKey,
  MAX_KNOWLEDGE_ENTRIES,
  parseKnowledgeEntries,
  serializeKnowledgeEntries,
  validateKnowledgeReviews,
  type AssistantKnowledgeEntry,
} from './assistant-knowledge'
import { AssistantKnowledgeEntryDialog } from './assistant-knowledge-entry-dialog'
import voiceHelpDrafts from './assistant-voice-help-drafts.json'

type AssistantKnowledgeEditorProps = {
  value: string
  onChange: (value: string) => void
  disabled?: boolean
}

export function AssistantKnowledgeEditor(props: AssistantKnowledgeEditorProps) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const queryClient = useQueryClient()
  const [editing, setEditing] = useState<{
    entry: AssistantKnowledgeEntry | null
    value: string
  } | null>(null)
  const [deleteTarget, setDeleteTarget] =
    useState<AssistantKnowledgeEntry | null>(null)
  const [operationError, setOperationError] = useState('')
  const [importing, setImporting] = useState(false)
  const [verification, setVerification] = useState({ value: '', error: '' })
  const latest = useRef({
    value: props.value,
    disabled: props.disabled,
    active: true,
  })
  const parsed = useMemo(() => {
    try {
      return { entries: parseKnowledgeEntries(props.value), error: '' }
    } catch (failure) {
      return {
        entries: [] as AssistantKnowledgeEntry[],
        error: knowledgeErrorKey(failure),
      }
    }
  }, [props.value])
  const hasReviews = parsed.entries.some((entry) =>
    Boolean(entry.reviewed_hash)
  )
  const checking = hasReviews && verification.value !== props.value
  const reviewError = hasReviews && !checking ? verification.error : ''
  const invalid = parsed.error || reviewError
  const busy = Boolean(props.disabled || importing || checking)

  useEffect(() => {
    latest.current = {
      value: props.value,
      disabled: props.disabled,
      active: true,
    }
    return () => {
      latest.current.active = false
    }
  }, [props.value, props.disabled])

  useEffect(() => {
    if (!hasReviews) return
    let active = true
    void validateKnowledgeReviews(parsed.entries)
      .then(() => {
        if (active) setVerification({ value: props.value, error: '' })
      })
      .catch((failure: unknown) => {
        if (active) {
          setVerification({
            value: props.value,
            error: knowledgeErrorKey(failure),
          })
        }
      })
    return () => {
      active = false
    }
  }, [hasReviews, parsed.entries, props.value])

  const handleImport = async () => {
    if (busy || invalid) return
    setOperationError('')
    setImporting(true)
    const originalValue = props.value
    try {
      const status = await queryClient.fetchQuery({
        ...statusQueryOptions,
        staleTime: 0,
      })
      const entries = importPublicFAQs(parsed.entries, status?.faq)
      if (!latest.current.active) return
      if (latest.current.disabled || originalValue !== latest.current.value) {
        setOperationError(
          'Knowledge changed while editing. Reopen the entry and try again.'
        )
        return
      }
      props.onChange(serializeKnowledgeEntries(entries))
    } catch (failure) {
      if (latest.current.active) setOperationError(knowledgeErrorKey(failure))
    } finally {
      if (latest.current.active) setImporting(false)
    }
  }

  const handleEntrySave = (entry: AssistantKnowledgeEntry) => {
    if (
      busy ||
      invalid ||
      !editing ||
      latest.current.disabled ||
      !latest.current.active
    ) {
      return
    }
    if (editing.value !== latest.current.value) {
      throw new Error(
        'Knowledge changed while editing. Reopen the entry and try again.'
      )
    }
    const entries = editing.entry
      ? parsed.entries.map((item) => (item.id === entry.id ? entry : item))
      : [...parsed.entries, entry]
    props.onChange(serializeKnowledgeEntries(entries))
    setEditing(null)
    setOperationError('')
  }

  const handleVoiceDraftImport = () => {
    if (busy || invalid) return
    setOperationError('')
    try {
      const entries = importVoiceHelpDrafts(parsed.entries, voiceHelpDrafts)
      if (entries.length !== parsed.entries.length) {
        props.onChange(serializeKnowledgeEntries(entries))
      }
    } catch (failure) {
      setOperationError(knowledgeErrorKey(failure))
    }
  }

  return (
    <div className='w-full max-w-full min-w-0 space-y-4'>
      <fieldset
        disabled={busy || Boolean(invalid)}
        className='w-full max-w-full min-w-0 space-y-4'
      >
        <div className='flex w-full max-w-full min-w-0 flex-wrap items-center justify-between gap-3'>
          <p className='text-muted-foreground text-sm'>
            {t('Knowledge entries: {{count}} / {{limit}}', {
              count: formatNumber(parsed.entries.length, locale),
              limit: formatNumber(MAX_KNOWLEDGE_ENTRIES, locale),
            })}
          </p>
          <div className='flex max-w-full min-w-0 flex-wrap gap-2'>
            <Button
              type='button'
              variant='outline'
              className='h-auto min-h-8 max-w-full whitespace-normal'
              disabled={
                busy ||
                Boolean(invalid) ||
                parsed.entries.length >= MAX_KNOWLEDGE_ENTRIES
              }
              onClick={handleVoiceDraftImport}
            >
              {t('Load Chinese voice help drafts')}
            </Button>
            <Button
              type='button'
              variant='outline'
              className='h-auto min-h-8 max-w-full whitespace-normal'
              disabled={busy || Boolean(invalid)}
              onClick={() => void handleImport()}
            >
              {importing
                ? t('Importing public FAQ...')
                : t('Import public FAQ as drafts')}
            </Button>
            <Button
              type='button'
              className='h-auto min-h-8 max-w-full whitespace-normal'
              disabled={
                busy ||
                Boolean(invalid) ||
                parsed.entries.length >= MAX_KNOWLEDGE_ENTRIES
              }
              onClick={() => {
                setOperationError('')
                setEditing({ entry: null, value: props.value })
              }}
            >
              <Plus data-icon='inline-start' />
              {t('Add knowledge entry')}
            </Button>
          </div>
        </div>
        {!invalid && parsed.entries.length === 0 && (
          <EmptyState
            icon={BookOpen}
            title={t('No assistant knowledge yet')}
            description={t(
              'Add public help or import public FAQ entries as drafts. Only reviewed entries are used by the assistant.'
            )}
            className='min-h-40'
          />
        )}
        {!invalid && parsed.entries.length > 0 && (
          <StaticDataTable
            className='w-full max-w-full min-w-0'
            data={parsed.entries}
            getRowKey={(entry) => entry.id}
            tableProps={{ 'aria-label': t('Assistant knowledge entries') }}
            columns={[
              {
                id: 'title',
                header: t('Knowledge title'),
                cellClassName: 'max-w-64',
                cell: (entry) => entry.title,
              },
              {
                id: 'revision',
                header: t('Version'),
                cell: (entry) => formatNumber(entry.revision, locale),
              },
              {
                id: 'status',
                header: t('Review status'),
                cell: (entry) => (
                  <Badge
                    variant={entry.reviewed_hash ? 'secondary' : 'outline'}
                  >
                    {entry.reviewed_hash && !checking
                      ? t('Reviewed')
                      : t('Draft')}
                  </Badge>
                ),
              },
              {
                id: 'source',
                header: t('Source page'),
                cellClassName: 'max-w-56',
                cell: (entry) => entry.source_url || t('Title only'),
              },
              {
                id: 'actions',
                header: t('Actions'),
                className: 'text-right',
                cell: (entry) => (
                  <StaticRowActions
                    editLabel={t('Edit knowledge entry')}
                    deleteLabel={t('Delete knowledge entry')}
                    menuLabel={t('Knowledge entry actions')}
                    editDisabled={busy}
                    deleteDisabled={busy}
                    onEdit={() => {
                      setOperationError('')
                      setEditing({ entry, value: props.value })
                    }}
                    onDelete={() => setDeleteTarget(entry)}
                  />
                ),
              },
            ]}
          />
        )}
      </fieldset>
      {checking && (
        <p role='status' className='text-muted-foreground text-sm'>
          {t('Checking knowledge reviews...')}
        </p>
      )}
      {(invalid || operationError) && (
        <Alert variant='destructive'>
          <AlertDescription>
            {t(invalid || operationError)}{' '}
            {t('Existing knowledge data has been preserved.')}
          </AlertDescription>
        </Alert>
      )}
      {editing && (
        <AssistantKnowledgeEntryDialog
          key={editing.entry?.id ?? 'new'}
          entry={editing.entry}
          disabled={busy || Boolean(invalid)}
          onClose={() => setEditing(null)}
          onSave={handleEntrySave}
        />
      )}
      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setDeleteTarget(null)
        }}
        title={t('Delete knowledge entry?')}
        desc={t(
          'This removes the entry from the settings draft. Save Changes is required to persist the deletion.'
        )}
        confirmText={t('Delete')}
        destructive
        disabled={busy || Boolean(invalid)}
        isLoading={busy}
        handleConfirm={() => {
          if (busy || invalid || !deleteTarget) return
          props.onChange(
            serializeKnowledgeEntries(
              parsed.entries.filter((entry) => entry.id !== deleteTarget.id)
            )
          )
          setDeleteTarget(null)
        }}
      />
    </div>
  )
}
