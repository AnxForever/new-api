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
import { Plus, WalletCards } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { getSelf } from '@/lib/api'
import { formatQuota } from '@/lib/format'
import { requireServerSuccess } from '@/lib/server-error-message'

const CREATOR_BALANCE_QUERY_KEY = ['creator-studio', 'balance'] as const

// The balance shared with the relay site, refreshed whenever the tab regains
// focus so a top-up made there shows up here.
export function CreatorBalanceChip() {
  const { t } = useTranslation()
  const balance = useQuery({
    queryKey: CREATOR_BALANCE_QUERY_KEY,
    queryFn: async ({ signal }) => {
      const response = requireServerSuccess(await getSelf(signal))
      return Number(response?.data?.quota ?? 0)
    },
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    meta: { errorToast: false },
  })

  if (balance.isPending) {
    return <Skeleton className='h-8 w-20 rounded-lg' />
  }
  if (balance.isError) return null

  const amount = formatQuota(balance.data)
  return (
    <Button
      size='sm'
      variant='outline'
      className='h-9 gap-1.5 rounded-lg px-2.5 font-mono text-xs tabular-nums md:h-8'
      aria-label={`${t('Current Balance')} ${amount}, ${t('Top-up')}`}
      title={t('Top-up')}
      render={<Link to='/wallet' />}
    >
      <WalletCards
        aria-hidden='true'
        className='text-muted-foreground size-3.5'
      />
      <span>{amount}</span>
      <span className='bg-foreground text-background -me-1 hidden items-center gap-0.5 rounded-md px-1.5 py-0.5 font-sans text-[11px] font-medium sm:inline-flex'>
        <Plus aria-hidden='true' className='size-3' />
        {t('Top-up')}
      </span>
    </Button>
  )
}
