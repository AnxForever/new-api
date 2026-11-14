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
import { RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import { LoadingState } from '@/components/loading-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { formatCurrencyFromUSD } from '@/lib/currency'
import { formatTimestamp } from '@/lib/format'

import type { useWalletReceipt } from '../hooks/use-wallet-receipt'
import type { TopupRecord } from '../types'

function ReceiptStatus(props: { status: TopupRecord['status'] }) {
  const { t } = useTranslation()
  let label = t('Awaiting credit confirmation')
  let variant: 'secondary' | 'outline' | 'warning' | 'destructive' = 'outline'
  if (props.status === 'success') {
    label = t('Credit confirmed')
    variant = 'secondary'
  }
  if (props.status === 'expired') {
    label = t('Expired')
    variant = 'warning'
  }
  if (props.status === 'failed') {
    label = t('Failed')
    variant = 'destructive'
  }
  return <Badge variant={variant}>{label}</Badge>
}

export function TopupConfirmationCard(props: {
  receipt: ReturnType<typeof useWalletReceipt>
  onOpenHistory: () => void
}) {
  const { t } = useTranslation()
  const receipt = props.receipt
  const hasReference = Boolean(receipt.marker?.tradeNo)
  const matched = receipt.matchedOrder
  let records = receipt.records.slice(0, 3)
  if (hasReference) records = matched ? [matched] : []

  return (
    <Card size='sm' aria-label={t('Top-up confirmation')}>
      <CardHeader>
        <CardTitle>{t('Top-up confirmation')}</CardTitle>
        <p className='text-muted-foreground text-xs'>
          {hasReference
            ? t('The status below belongs to the order opened in this tab.')
            : t(
                'These are your recent top-ups. Without an exact order reference, no result is assumed for the checkout you just opened.'
              )}
        </p>
      </CardHeader>
      <CardContent className='space-y-3'>
        {receipt.error && (
          <p role='alert' className='text-destructive text-sm'>
            {t(
              'The check failed. The last available balance and records are shown. Please try again.'
            )}
          </p>
        )}
        {hasReference && (
          <div className='flex min-w-0 items-start gap-1 text-xs'>
            <span className='min-w-0 flex-1 break-all'>
              {t('Order Number')}: {receipt.marker?.tradeNo}
            </span>
            <CopyButton
              value={receipt.marker?.tradeNo ?? ''}
              className='size-6'
              aria-label={t('Copy order number')}
            />
          </div>
        )}
        {matched?.status === 'success' && (
          <p role='status' className='text-sm font-medium'>
            {t('This top-up has been credited to your account.')}
          </p>
        )}
        {hasReference && (!matched || matched.status === 'pending') && (
          <p role='status' className='text-muted-foreground text-sm'>
            {t(
              'Credit is not confirmed yet. If you already paid, do not pay again; check later or contact support with the order number.'
            )}
          </p>
        )}
        {matched?.status === 'expired' && (
          <p role='status' className='text-muted-foreground text-sm'>
            {t(
              'This order has expired. If you already paid, contact support with the order number.'
            )}
          </p>
        )}
        {matched?.status === 'failed' && (
          <p role='status' className='text-muted-foreground text-sm'>
            {t(
              'This order is marked failed. If you already paid, contact support with the order number.'
            )}
          </p>
        )}
        {receipt.refreshing && !receipt.checkedAt && (
          <div role='status'>
            <LoadingState
              inline
              size='sm'
              message={t('Checking your balance and top-up records…')}
            />
          </div>
        )}
        {records.length > 0 ? (
          <ul
            className='space-y-2'
            aria-label={
              hasReference
                ? t('Matched top-up record')
                : t('Your recent top-up records')
            }
          >
            {records.map((record) => (
              <li
                key={record.trade_no}
                className='flex min-w-0 flex-wrap items-start justify-between gap-2 rounded-md border p-2.5'
              >
                <div className='min-w-0 flex-1 space-y-1'>
                  <p className='text-xs break-all'>{record.trade_no}</p>
                  <p className='text-muted-foreground text-xs'>
                    {formatTimestamp(record.create_time)} ·{' '}
                    {formatCurrencyFromUSD(record.money)}
                  </p>
                </div>
                <ReceiptStatus status={record.status} />
              </li>
            ))}
          </ul>
        ) : (
          !receipt.refreshing &&
          !receipt.error && (
            <p className='text-muted-foreground text-sm'>
              {hasReference
                ? t(
                    'No exact matching record was found yet. You can check again shortly.'
                  )
                : t('No recent top-up records found.')}
            </p>
          )
        )}
        {receipt.pending && !receipt.autoChecking && !receipt.refreshing && (
          <p className='text-muted-foreground text-xs'>
            {t('Automatic checks have paused. You can check again manually.')}
          </p>
        )}
        <div className='flex flex-wrap gap-2'>
          <Button
            type='button'
            size='sm'
            disabled={!receipt.available || receipt.refreshing}
            onClick={() => void receipt.refresh(true)}
          >
            <RefreshCw className='size-4' aria-hidden='true' />
            {t('I have paid, check credit')}
          </Button>
          <Button
            type='button'
            variant='outline'
            size='sm'
            onClick={props.onOpenHistory}
          >
            {t('View my top-up records')}
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}
