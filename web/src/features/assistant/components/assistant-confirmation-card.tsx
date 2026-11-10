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
import { KeyRound } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import {
  AssistantRequestError,
  cancelAssistantAction,
  confirmAssistantAction,
} from '../api'
import type { ChatItem } from '../types'
import { AssistantKeyResult } from './assistant-key-result'

type Confirmation = Extract<ChatItem, { kind: 'confirmation' }>
type ActionState =
  | 'pending'
  | 'confirming'
  | 'cancelling'
  | 'created'
  | 'cancelled'
  | 'expired'
  | 'failed'

export function AssistantConfirmationCard(props: {
  item: Confirmation
  writeEnabled: boolean
}) {
  const { t, i18n } = useTranslation()
  const [state, setState] = useState<ActionState>('pending')
  const [apiKey, setApiKey] = useState<string | null>(null)
  const [errorKey, setErrorKey] = useState('')
  const request = useRef<AbortController | null>(null)
  const busy = useRef(false)
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)

  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => {
    const remaining = props.item.expiresAt * 1000 - Date.now()
    const expire = () =>
      setState((previous) => (previous === 'pending' ? 'expired' : previous))
    if (remaining <= 0) {
      expire()
      return
    }
    const timer = window.setTimeout(expire, remaining)
    return () => window.clearTimeout(timer)
  }, [props.item.expiresAt])

  const handleAction = async (confirm: boolean) => {
    if (busy.current || state !== 'pending') return
    if (Date.now() >= props.item.expiresAt * 1000) {
      setState('expired')
      return
    }
    busy.current = true
    const controller = new AbortController()
    request.current = controller
    setState(confirm ? 'confirming' : 'cancelling')
    try {
      if (confirm) {
        const result = await confirmAssistantAction(
          props.item.actionId,
          props.item.nonce,
          controller.signal
        )
        if (controller.signal.aborted) return
        setApiKey(result.key)
        setState('created')
      } else {
        await cancelAssistantAction(props.item.actionId, controller.signal)
        if (!controller.signal.aborted) setState('cancelled')
      }
    } catch (error) {
      if (controller.signal.aborted) return
      let message =
        'Could not complete this action. Check API keys before trying again.'
      if (error instanceof AssistantRequestError && error.status === 409) {
        message = 'This action has been processed'
      }
      if (error instanceof AssistantRequestError && error.status === 410) {
        message = 'This action expired'
      }
      setErrorKey(message)
      setState('failed')
    } finally {
      if (!controller.signal.aborted) busy.current = false
    }
  }

  return (
    <Card size='sm' className='my-2'>
      <CardHeader>
        <CardTitle className='flex items-center gap-2'>
          <KeyRound className='size-4' aria-hidden='true' />
          {t('Create API key')}
        </CardTitle>
      </CardHeader>
      <CardContent className='space-y-3'>
        <dl className='grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs'>
          <dt className='text-muted-foreground'>{t('Name')}</dt>
          <dd className='min-w-0 break-all'>{props.item.summary.name}</dd>
          <dt className='text-muted-foreground'>{t('Quota')}</dt>
          <dd>
            {props.item.summary.unlimited_quota
              ? t('Unlimited quota')
              : t('Limited quota')}
          </dd>
          <dt className='text-muted-foreground'>{t('Expiration')}</dt>
          <dd>
            {props.item.summary.expired_days === null
              ? t('Never expires')
              : t('Expires in {{days}} days', {
                  days: formatNumber(props.item.summary.expired_days, locale),
                })}
          </dd>
        </dl>
        {state === 'created' && apiKey && (
          <AssistantKeyResult
            apiKey={apiKey}
            onDismiss={() => setApiKey(null)}
          />
        )}
        {state === 'created' && !apiKey && (
          <p role='status' className='text-sm'>
            {t('API key created')}
          </p>
        )}
        {state === 'cancelled' && (
          <p role='status' className='text-sm'>
            {t('Cancelled')}
          </p>
        )}
        {state === 'expired' && (
          <p role='status' className='text-sm'>
            {t('This action expired')}
          </p>
        )}
        {state === 'failed' && (
          <p role='alert' className='text-destructive text-sm'>
            {t(errorKey)}
          </p>
        )}
        {(state === 'pending' ||
          state === 'confirming' ||
          state === 'cancelling') && (
          <>
            <p className='text-muted-foreground text-xs'>
              {t('The assistant can only create this key after you confirm.')}
            </p>
            {!props.writeEnabled && (
              <p className='text-muted-foreground text-xs'>
                {t('Key creation is disabled')}
              </p>
            )}
            <div className='flex gap-2'>
              <Button
                size='sm'
                disabled={state !== 'pending' || !props.writeEnabled}
                onClick={() => void handleAction(true)}
              >
                {state === 'confirming'
                  ? t('Creating…')
                  : t('Confirm creation')}
              </Button>
              <Button
                size='sm'
                variant='outline'
                disabled={state !== 'pending'}
                onClick={() => void handleAction(false)}
              >
                {t('Cancel')}
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}
