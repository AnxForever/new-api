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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { CopyButton } from '@/components/copy-button'
import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { toIntlLocale } from '@/i18n/languages'
import { formatCompactNumber, formatTimestampToDate } from '@/lib/format'

import {
  createVoicePackageKey,
  getVoicePackageKeys,
  revokeVoicePackageKey,
  VOICE_PACKAGE_KEYS_QUERY_KEY,
} from './api'
import type { VoicePackageKey } from './types'

export function VoicePackageKeysCard() {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const [name, setName] = useState('')
  const [createdKey, setCreatedKey] = useState('')
  const [revoking, setRevoking] = useState<VoicePackageKey | null>(null)
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const query = useQuery({
    queryKey: VOICE_PACKAGE_KEYS_QUERY_KEY,
    queryFn: getVoicePackageKeys,
  })

  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: VOICE_PACKAGE_KEYS_QUERY_KEY })

  const create = useMutation({
    mutationFn: () => createVoicePackageKey(name),
    onSuccess: (data) => {
      setCreatedKey(data.key)
      setName('')
      void refresh()
    },
    onError: (error: unknown) => {
      toast.error(
        error instanceof Error ? error.message : t('Unable to create key')
      )
    },
  })

  const revoke = useMutation({
    mutationFn: (keyId: number) => revokeVoicePackageKey(keyId),
    onSuccess: () => {
      setRevoking(null)
      void refresh()
    },
    onError: (error: unknown) => {
      toast.error(
        error instanceof Error ? error.message : t('Unable to revoke key')
      )
    },
  })

  if (query.isPending) return <LoadingState />
  if (query.isError) return <ErrorState onRetry={() => void query.refetch()} />

  const data = query.data
  const remaining = Math.max(0, data.chars_limit - data.chars_used)

  return (
    <section
      aria-label={t('Package API keys')}
      className='space-y-4 rounded-2xl border border-dashed p-4 sm:p-5'
    >
      <div className='space-y-1'>
        <h4 className='font-medium'>{t('Package API keys')}</h4>
        <p className='text-muted-foreground text-sm leading-relaxed'>
          {t(
            'Create a key for your own app or companion client. It works only with this voice package and never uses the relay token pool.'
          )}
        </p>
      </div>

      <div className='text-muted-foreground flex flex-wrap gap-x-5 gap-y-1 text-sm'>
        <span>
          {t('{{used}} / {{limit}} characters used', {
            used: formatCompactNumber(data.chars_used, locale),
            limit: formatCompactNumber(data.chars_limit, locale),
          })}
        </span>
        <span>
          {t('{{count}} characters remaining', {
            count: formatCompactNumber(remaining, locale),
          })}
        </span>
      </div>

      <div className='space-y-2'>
        <label htmlFor='package-key-name' className='text-sm font-medium'>
          {t('Key name')}
        </label>
        <form
          className='flex flex-col gap-2 sm:flex-row'
          onSubmit={(event) => {
            event.preventDefault()
            create.mutate()
          }}
        >
          <Input
            id='package-key-name'
            value={name}
            maxLength={64}
            placeholder={t('For example: companion app')}
            onChange={(event) => setName(event.target.value)}
          />
          <Button type='submit' disabled={create.isPending}>
            {create.isPending ? t('Creating…') : t('Create key')}
          </Button>
        </form>
      </div>

      {createdKey ? (
        <div className='space-y-2 rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3'>
          <p className='text-sm font-medium'>{t('Copy this key now')}</p>
          <p className='text-muted-foreground text-sm'>
            {t('For your security, the full key is shown only once.')}
          </p>
          <div className='flex items-center gap-2'>
            <Input
              readOnly
              value={createdKey}
              aria-label={t('New package API key')}
              className='font-mono text-xs'
              onFocus={(event) => event.currentTarget.select()}
            />
            <CopyButton
              value={createdKey}
              variant='outline'
              aria-label={t('Copy new package API key')}
            />
          </div>
          <Button variant='ghost' size='sm' onClick={() => setCreatedKey('')}>
            {t('Done')}
          </Button>
        </div>
      ) : null}

      <div className='space-y-2'>
        <p className='text-sm font-medium'>{t('Speech endpoint')}</p>
        <div className='flex items-center gap-2'>
          <Input
            readOnly
            value={data.speech_url}
            aria-label={t('Speech endpoint')}
            className='font-mono text-xs'
            onFocus={(event) => event.currentTarget.select()}
          />
          <CopyButton
            value={data.speech_url}
            variant='outline'
            aria-label={t('Copy speech endpoint')}
          />
        </div>
        <p className='text-muted-foreground text-sm'>
          {t(
            'Send requests as JSON with model, input, voice, and optional voice_settings.'
          )}
        </p>
      </div>

      {data.keys.length > 0 ? (
        <ul className='divide-border divide-y rounded-xl border'>
          {data.keys.map((key) => (
            <li
              key={key.id}
              className='flex items-center justify-between gap-3 p-3'
            >
              <div className='min-w-0'>
                <p className='truncate text-sm font-medium'>{key.name}</p>
                <p className='text-muted-foreground font-mono text-xs'>
                  {key.key_prefix}…
                </p>
                <p className='text-muted-foreground text-xs'>
                  {t('Created {{date}}', {
                    date: formatTimestampToDate(key.created_at),
                  })}
                </p>
              </div>
              <Button
                variant='outline'
                size='sm'
                onClick={() => setRevoking(key)}
              >
                {t('Revoke')}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className='text-muted-foreground text-sm'>
          {t('No package keys yet')}
        </p>
      )}

      <ConfirmDialog
        open={revoking != null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null)
        }}
        title={t('Revoke this key?')}
        desc={t('Apps using this key will stop working immediately.')}
        confirmText={t('Revoke')}
        isLoading={revoke.isPending}
        handleConfirm={() => {
          if (revoking) revoke.mutate(revoking.id)
        }}
      />
    </section>
  )
}
