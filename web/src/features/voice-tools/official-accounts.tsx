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
import { Plus, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { formatTimestampToDate } from '@/lib/format'

import {
  getOfficialAccountReport,
  sweepOfficialAccounts,
  type FishOfficialAccount,
} from './api'
import { OfficialAccountDialog } from './official-account-dialog'
import {
  OFFICIAL_ACCOUNT_STATE_LABELS,
  type OfficialAccount,
  type OfficialAccountState,
} from './types'

const OFFICIAL_ACCOUNTS_QUERY_KEY = ['voice-tools', 'official-accounts']

const STATE_BADGES: Record<
  OfficialAccountState,
  'default' | 'secondary' | 'warning' | 'destructive' | 'outline'
> = {
  active: 'default',
  spare: 'secondary',
  draining: 'warning',
  retired: 'outline',
  dead: 'destructive',
}

/**
 * The bought official accounts: which serve the shared pool, which wait for
 * a voice package, and when each ends. Voices on an ending account are moved
 * off by the adapter's sweep before the account lapses.
 */
export function OfficialAccountsPanel() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<OfficialAccount | null>(null)
  const accounts = useQuery({
    queryKey: OFFICIAL_ACCOUNTS_QUERY_KEY,
    queryFn: getOfficialAccountReport,
  })
  const isFish = accounts.data?.provider === 'fish'
  const refresh = () =>
    void queryClient.invalidateQueries({
      queryKey: OFFICIAL_ACCOUNTS_QUERY_KEY,
    })

  const sweep = useMutation({
    mutationFn: sweepOfficialAccounts,
    onSuccess: (result) => {
      toast.success(
        result.busy ? t('A check is already running') : t('Accounts checked')
      )
      refresh()
    },
  })

  const body = () => {
    if (accounts.isPending) return <LoadingState />
    if (accounts.isError) {
      return <ErrorState onRetry={() => void accounts.refetch()} />
    }
    const reportAccounts = accounts.data?.accounts ?? []
    if (isFish) {
      const fishAccounts = reportAccounts.filter(
        (account): account is FishOfficialAccount => 'account_id' in account
      )
      return (
        <div className='space-y-3'>
          <p className='text-muted-foreground text-sm'>
            {t(
              'Fish is the active official voice provider. Its shared pool replaces ElevenLabs key and slot management.'
            )}
          </p>
          {accounts.data?.official_error ? (
            <p className='text-destructive text-sm'>
              {accounts.data.official_error}
            </p>
          ) : null}
          <div className='overflow-x-auto rounded-lg border'>
            <table className='w-full text-sm'>
              <thead className='bg-muted/50 text-left'>
                <tr>
                  <th className='p-2'>{t('Account')}</th>
                  <th className='p-2'>{t('State')}</th>
                  <th className='p-2'>{t('Clones')}</th>
                </tr>
              </thead>
              <tbody>
                {fishAccounts.map((account) => (
                  <tr className='border-t' key={account.account_id}>
                    <td className='p-2'>
                      <div className='font-medium'>
                        {account.label || t('Fish shared pool')}
                      </div>
                      <div className='text-muted-foreground font-mono text-xs'>
                        {account.account_id}
                      </div>
                    </td>
                    <td className='p-2'>{account.state}</td>
                    <td className='p-2 tabular-nums'>{account.clones}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )
    }
    if (reportAccounts.length === 0) {
      return (
        <p className='text-muted-foreground text-sm'>
          {t('No official accounts yet.')}
        </p>
      )
    }
    return (
      <div className='overflow-x-auto rounded-lg border'>
        <table className='w-full text-sm'>
          <thead className='bg-muted/50 text-left'>
            <tr>
              <th className='p-2'>{t('Account')}</th>
              <th className='p-2'>{t('State')}</th>
              <th className='p-2'>{t('Ends on')}</th>
              <th className='p-2'>{t('Voice slots')}</th>
              <th className='p-2'>{t('Voices only here')}</th>
              <th className='p-2'>{t('Plan')}</th>
              <th className='p-2'>{t('Voice package')}</th>
              <th className='p-2'>
                <span className='sr-only'>{t('Actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {reportAccounts.map((account) => {
              if (!('key_id' in account)) return null
              return (
                <tr key={account.key_id} className='border-t align-top'>
                  <td className='p-2'>
                    <div className='font-medium'>
                      {account.label || t('Unnamed')}
                    </div>
                    <div className='text-muted-foreground font-mono text-xs'>
                      {account.key_id}
                    </div>
                    {account.note ? (
                      <div className='text-muted-foreground text-xs'>
                        {account.note}
                      </div>
                    ) : null}
                  </td>
                  <td className='space-y-1 p-2'>
                    <Badge variant={STATE_BADGES[account.state] ?? 'outline'}>
                      {t(OFFICIAL_ACCOUNT_STATE_LABELS[account.state])}
                    </Badge>
                    {account.rescue.length > 0 ? (
                      <div className='text-xs'>
                        {t('{{n}} voices to move', {
                          n: account.rescue.length,
                        })}
                      </div>
                    ) : null}
                    {account.lost.length > 0 ? (
                      <div className='text-destructive text-xs'>
                        {t('{{n}} voices lost', { n: account.lost.length })}
                      </div>
                    ) : null}
                  </td>
                  <td className='p-2'>
                    {account.expires
                      ? formatTimestampToDate(account.expires)
                      : '-'}
                  </td>
                  <td className='p-2 tabular-nums'>
                    {account.slots
                      ? `${account.slots.used}/${account.slots.limit}`
                      : '-'}
                  </td>
                  <td className='p-2 tabular-nums'>
                    {account.exclusive}/{account.voices}
                  </td>
                  <td className='p-2'>
                    <div>{account.health?.tier || '-'}</div>
                    {account.health?.error ? (
                      <div className='text-destructive text-xs'>
                        {account.health.error}
                      </div>
                    ) : null}
                  </td>
                  <td className='p-2 font-mono text-xs'>
                    {account.team || '-'}
                  </td>
                  <td className='p-2 text-right'>
                    <Button
                      size='sm'
                      variant='ghost'
                      aria-label={t('Edit {{name}}', {
                        name: account.label || account.key_id,
                      })}
                      onClick={() => setEditing(account)}
                    >
                      {t('Edit')}
                    </Button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className='flex flex-wrap items-center gap-2'>
          {t('Official accounts')}
          {!isFish ? (
            <div className='ms-auto flex gap-2'>
              <Button
                size='sm'
                variant='outline'
                disabled={sweep.isPending}
                onClick={() => sweep.mutate()}
              >
                <RefreshCw aria-hidden='true' />
                {t('Check now')}
              </Button>
              <Button size='sm' onClick={() => setAdding(true)}>
                <Plus aria-hidden='true' />
                {t('Add an account')}
              </Button>
            </div>
          ) : null}
        </CardTitle>
        <CardDescription>
          {isFish
            ? t('Active Fish shared-pool provider and clone status.')
            : t(
                'Serving accounts carry the shared pool; held accounts wait for a voice package. Voices on an account that is ending are moved off before it lapses.'
              )}
        </CardDescription>
      </CardHeader>
      <CardContent>{body()}</CardContent>
      {adding ? (
        <OfficialAccountDialog
          open
          onOpenChange={setAdding}
          onSaved={refresh}
        />
      ) : null}
      {editing ? (
        <OfficialAccountDialog
          key={editing.key_id}
          open
          onOpenChange={(open) => {
            if (!open) setEditing(null)
          }}
          account={editing}
          onSaved={refresh}
        />
      ) : null}
    </Card>
  )
}
