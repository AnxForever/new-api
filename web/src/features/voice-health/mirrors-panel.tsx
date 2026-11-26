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
import { Copy, Loader2, RefreshCw, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { CopyButton } from '@/components/copy-button'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import {
  createVoiceMirror,
  getVoiceMirrorReport,
  removeVoiceMirror,
} from './api'
import type { VoiceMirrorReport, VoiceMirrorVoice } from './types'

function categoryLabel(category: string, t: (key: string) => string) {
  if (category === 'cloned') return t('Cloned')
  if (category === 'generated') return t('Generated')
  if (category === 'premade') return t('Premade')
  if (category === 'professional') return t('Professional')
  return '-'
}

/**
 * A voice that exists on only one account cannot follow the balance. This
 * panel lists those voices next to what each account has left, and copies one
 * onto the other account on request. Callers keep the same voice id.
 */
export function VoiceMirrorsPanel() {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const [report, setReport] = useState<VoiceMirrorReport | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [pending, setPending] = useState('')
  const [confirmVoice, setConfirmVoice] = useState<VoiceMirrorVoice | null>(
    null
  )

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setReport(await getVoiceMirrorReport())
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('Could not read the voices limited to one account.')
      )
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void load()
  }, [load])

  async function run(action: 'create' | 'remove', voice: VoiceMirrorVoice) {
    const busy = `${action}:${voice.voice_id}`
    setPending(busy)
    try {
      if (action === 'create') {
        const result = await createVoiceMirror(voice.voice_id)
        if (result.mirrored) {
          toast.success(t('A copy now speaks on another account.'), {
            description: t('Account {{key}}', { key: result.key_id || '-' }),
          })
        } else {
          toast.info(t('No account could take a copy.'), {
            description: result.reason || undefined,
          })
        }
      } else {
        const removal = await removeVoiceMirror(voice.voice_id)
        if (removal.removed.length === 0) {
          toast.info(t('There was no copy to remove.'))
        } else {
          toast.success(t('The copies were removed.'))
        }
      }
      setConfirmVoice(null)
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setPending('')
    }
  }

  const accounts = report?.accounts ?? []
  const voices = report?.voices ?? []
  const officialError = report?.official_error ?? ''

  return (
    <Card>
      <CardHeader>
        <CardTitle className='flex items-center gap-2'>
          {t('Voices on one account')}
          <Button
            className='ms-auto'
            disabled={loading}
            size='sm'
            variant='outline'
            onClick={() => void load()}
          >
            <RefreshCw aria-hidden='true' />
            {t('Refresh')}
          </Button>
        </CardTitle>
        <CardDescription>
          {t(
            'A voice on only one account cannot follow the balance. Copying it to the other account spends one voice slot there, never credits, and callers keep using the same voice id.'
          )}
        </CardDescription>
        {error ? <p className='text-destructive text-sm'>{error}</p> : null}
      </CardHeader>
      <CardContent className='space-y-4'>
        {accounts.length > 0 ? (
          <div className='flex flex-wrap gap-2'>
            {accounts.map((account) => (
              <Badge key={account.key_id} variant='outline'>
                {t('Account {{key}}', { key: account.key_id || '-' })}
                {': '}
                <span className='tabular-nums'>
                  {account.remaining == null
                    ? t('Unknown')
                    : formatNumber(account.remaining, locale)}
                </span>
              </Badge>
            ))}
          </div>
        ) : null}

        {loading && !report ? (
          <Loader2 aria-hidden='true' className='size-4 animate-spin' />
        ) : null}

        {!loading && error === '' && officialError !== '' ? (
          <p className='text-muted-foreground text-sm'>
            {t(
              'The official voice list could not be read just now, so this list is not known to be complete. Try again in a minute.'
            )}
          </p>
        ) : null}

        {/* A failed load leaves no report at all; the all-clear sentence would
            claim the opposite of what the error above it says. */}
        {!loading &&
        error === '' &&
        officialError === '' &&
        voices.length === 0 ? (
          <p className='text-muted-foreground text-sm'>
            {t('Every voice can be spoken on more than one account.')}
          </p>
        ) : null}

        {voices.length > 0 ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('Voice')}</TableHead>
                <TableHead>{t('Category')}</TableHead>
                <TableHead>{t('Held by')}</TableHead>
                <TableHead>{t('Copies')}</TableHead>
                <TableHead>{t('Actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {voices.map((voice) => (
                <TableRow key={voice.voice_id}>
                  <TableCell>
                    <div className='flex items-center gap-1'>
                      <div className='min-w-0'>
                        <p className='truncate font-medium'>
                          {voice.name || voice.voice_id}
                        </p>
                        <p className='text-muted-foreground truncate font-mono text-xs'>
                          {voice.voice_id}
                        </p>
                      </div>
                      <CopyButton
                        aria-label={t('Copy voice ID')}
                        className='size-6'
                        value={voice.voice_id}
                        variant='ghost'
                      />
                    </div>
                  </TableCell>
                  <TableCell>{categoryLabel(voice.category, t)}</TableCell>
                  <TableCell className='font-mono text-xs'>
                    {voice.holder || '-'}
                  </TableCell>
                  <TableCell>
                    {voice.mirrored.length === 0 ? (
                      <span className='text-muted-foreground'>-</span>
                    ) : (
                      <div className='flex flex-wrap gap-1'>
                        {voice.mirrored.map((keyId) => (
                          <Badge key={keyId} variant='secondary'>
                            {keyId}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className='flex flex-wrap items-center gap-2'>
                      {voice.mirrorable ? (
                        <Button
                          disabled={pending !== ''}
                          size='sm'
                          variant='outline'
                          onClick={() => void run('create', voice)}
                        >
                          {pending === `create:${voice.voice_id}` ? (
                            <Loader2
                              aria-hidden='true'
                              className='animate-spin'
                            />
                          ) : (
                            <Copy aria-hidden='true' />
                          )}
                          {t('Copy to another account')}
                        </Button>
                      ) : null}
                      {voice.mirrored.length > 0 ? (
                        <Button
                          disabled={pending !== ''}
                          size='sm'
                          variant='destructive'
                          onClick={() => setConfirmVoice(voice)}
                        >
                          {pending === `remove:${voice.voice_id}` ? (
                            <Loader2
                              aria-hidden='true'
                              className='animate-spin'
                            />
                          ) : (
                            <Trash2 aria-hidden='true' />
                          )}
                          {t('Remove copies')}
                        </Button>
                      ) : null}
                      {!voice.mirrorable && voice.mirrored.length === 0 ? (
                        <span className='text-muted-foreground text-xs'>
                          {t('Not copyable')}
                        </span>
                      ) : null}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : null}
      </CardContent>

      <ConfirmDialog
        destructive
        desc={t(
          'Callers keep using "{{name}}"; only the extra copies on other accounts are deleted.',
          {
            name: confirmVoice?.name || confirmVoice?.voice_id || '',
          }
        )}
        handleConfirm={() => {
          if (confirmVoice) void run('remove', confirmVoice)
        }}
        isLoading={pending === `remove:${confirmVoice?.voice_id ?? ''}`}
        open={confirmVoice !== null}
        title={t('Remove the copies?')}
        confirmText={t('Remove copies')}
        onOpenChange={(open) => {
          if (!open) setConfirmVoice(null)
        }}
      />
    </Card>
  )
}
