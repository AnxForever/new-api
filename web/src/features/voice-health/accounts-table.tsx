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

import { StatusBadge, type StatusVariant } from '@/components/status-badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { toIntlLocale } from '@/i18n/languages'
import {
  formatNumber,
  formatPercent,
  formatTimestampToDate,
} from '@/lib/format'
import { cn } from '@/lib/utils'

import { creditLevel, remainingPercent, type CreditLevel } from './credits'
import type { VoiceAccountCredit } from './types'

const LEVEL_COLOR: Record<CreditLevel, string> = {
  ok: 'text-emerald-500',
  warning: 'text-amber-500',
  danger: 'text-rose-500',
  unknown: 'text-muted-foreground',
}

/** The adapter reports a read failure only on keys it actually probed. */
function accountStatus(
  account: VoiceAccountCredit,
  t: (key: string) => string
): { variant: StatusVariant; label: string } {
  if (account.error) return { variant: 'danger', label: t('Read failed') }
  if (account.resting) return { variant: 'warning', label: t('Resting') }
  if (account.available) return { variant: 'success', label: t('Available') }
  return { variant: 'neutral', label: t('Unknown') }
}

function AccountRow(props: { account: VoiceAccountCredit; reserve: number }) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const percent = remainingPercent(props.account)
  const level = creditLevel(percent)
  // Credits the budget guard actually lets through after the reserve is held
  // back; a negative value means the account can no longer serve requests.
  const effective =
    props.account.remaining == null
      ? null
      : props.account.remaining - props.reserve
  const status = accountStatus(props.account, t)

  return (
    <TableRow>
      <TableCell className='font-mono'>{props.account.key_id || '-'}</TableCell>
      <TableCell className='tabular-nums'>
        {props.account.used == null || props.account.limit == null
          ? '-'
          : `${formatNumber(props.account.used, locale)} / ${formatNumber(props.account.limit, locale)}`}
      </TableCell>
      <TableCell>
        {percent == null ? (
          <span className='text-muted-foreground'>{t('Unknown')}</span>
        ) : (
          <div className='flex w-36 flex-col gap-1'>
            <span className={cn('tabular-nums', LEVEL_COLOR[level])}>
              {formatPercent(percent)}
            </span>
            <Progress
              value={Math.min(100, Math.max(0, percent))}
              aria-label={t('Remaining percentage')}
              className={cn(
                'w-full [&_[data-slot=progress-indicator]]:bg-current',
                LEVEL_COLOR[level]
              )}
            />
          </div>
        )}
      </TableCell>
      <TableCell
        className={cn(
          'tabular-nums',
          effective != null && effective < 0 && 'text-destructive'
        )}
      >
        {effective == null ? '-' : formatNumber(effective, locale)}
      </TableCell>
      <TableCell>
        <StatusBadge variant={status.variant} copyable={false}>
          {status.label}
        </StatusBadge>
      </TableCell>
      <TableCell className='text-muted-foreground'>
        {formatTimestampToDate(props.account.reset_unix)}
      </TableCell>
    </TableRow>
  )
}

export function VoiceAccountsTable(props: {
  accounts: VoiceAccountCredit[]
  reserve: number
  provider?: string
}) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const isFish = props.provider === 'fish'

  if (isFish) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>{t('Fish shared pool accounts')}</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('Account')}</TableHead>
                <TableHead>{t('Provider')}</TableHead>
                <TableHead>{t('State')}</TableHead>
                <TableHead>{t('Clones')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {props.accounts.map((account, index) => (
                <TableRow key={account.account_id || account.key_id || index}>
                  <TableCell>
                    <div className='font-medium'>{account.label || '-'}</div>
                    <div className='text-muted-foreground font-mono text-xs'>
                      {account.account_id || account.key_id || '-'}
                    </div>
                  </TableCell>
                  <TableCell>Fish</TableCell>
                  <TableCell>{account.state || t('Unknown')}</TableCell>
                  <TableCell className='tabular-nums'>
                    {formatNumber(account.clones ?? 0, locale)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('Official keys')}</CardTitle>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('Key')}</TableHead>
              <TableHead>{t('Used / Limit')}</TableHead>
              <TableHead>{t('Remaining percentage')}</TableHead>
              <TableHead>{t('Effective available')}</TableHead>
              <TableHead>{t('Status')}</TableHead>
              <TableHead>{t('Resets')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {props.accounts.map((account, index) => (
              <AccountRow
                key={account.key_id || index}
                account={account}
                reserve={props.reserve}
              />
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  )
}
