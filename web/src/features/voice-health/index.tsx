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
import { Link } from '@tanstack/react-router'
import { KeyRound } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@/components/empty-state'
import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'

import { VoiceAccountsTable } from './accounts-table'
import { getVoiceAccountHealth } from './api'
import { VoiceMirrorsPanel } from './mirrors-panel'
import { VoiceHealthSummary } from './summary-cards'

export function VoiceHealth() {
  const { t } = useTranslation()
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['voice-account-health'],
    queryFn: getVoiceAccountHealth,
    refetchInterval: 60_000,
  })

  let content: ReactNode = null
  if (isLoading) {
    content = <LoadingState />
  } else if (isError) {
    content = (
      <ErrorState
        title={t('Failed to load the voice account health')}
        description={error instanceof Error ? error.message : String(error)}
      />
    )
  } else if (data && (data.accounts.length || data.provider === 'fish')) {
    content = (
      <>
        <VoiceHealthSummary report={data} />
        <VoiceAccountsTable
          accounts={data.accounts}
          reserve={data.reserve}
          provider={data.provider}
        />
        {data.provider !== 'fish' ? <VoiceMirrorsPanel /> : null}
        {data.official_error ? (
          <p className='text-destructive text-sm'>{data.official_error}</p>
        ) : null}
      </>
    )
  } else if (data) {
    content = (
      <EmptyState
        icon={KeyRound}
        title={t('No official voice keys are configured')}
        description={t(
          'The voice adapter reported no official provider keys, so there is no allowance to show.'
        )}
      />
    )
  }

  return (
    <div className='flex flex-col gap-4 p-4'>
      <div>
        <h1 className='text-lg font-semibold'>{t('Voice Account Health')}</h1>
        <p className='text-muted-foreground text-sm'>
          {t(
            'Official provider reachability, shared-pool state and clone status reported by the voice adapter. The panel refreshes every minute and never changes routing or billing.'
          )}
        </p>
      </div>
      {content}
      <p className='text-muted-foreground text-sm'>
        {data?.provider === 'fish'
          ? t(
              'Fish clone capacity and pool state are reported by the shared voice adapter.'
            )
          : t(
              'Clone slots and monthly create/edit allowances live in the shared account operations page.'
            )}{' '}
        <Link
          className='text-foreground underline underline-offset-4'
          to='/voice-tools'
        >
          {t('Shared account operations')}
        </Link>
      </p>
    </div>
  )
}
