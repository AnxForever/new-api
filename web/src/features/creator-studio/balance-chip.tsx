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
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { getSelf } from '@/lib/api'
import { formatQuota } from '@/lib/format'
import { requireServerSuccess } from '@/lib/server-error-message'

const CREATOR_BALANCE_QUERY_KEY = ['creator-studio', 'balance'] as const

// The balance shared with the relay site, refreshed whenever the tab regains
// focus so a top-up made there shows up here.
export function CreatorBalanceChip(props: { inMenu?: boolean }) {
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

  const amount = balance.data === undefined ? null : formatQuota(balance.data)
  const topUpLabel = t('Top-up')
  const balanceLabel =
    amount === null
      ? topUpLabel
      : `${t('Current Balance')} ${amount}, ${topUpLabel}`

  if (props.inMenu) {
    return (
      <DropdownMenuItem
        aria-label={balanceLabel}
        render={<Link to='/wallet' />}
      >
        <WalletCards aria-hidden='true' />
        {topUpLabel}
        {amount !== null && (
          <span className='text-muted-foreground ms-auto tabular-nums'>
            {amount}
          </span>
        )}
      </DropdownMenuItem>
    )
  }

  if (balance.isPending) {
    return <Skeleton className='h-8 w-20 rounded-lg' />
  }
  if (balance.isError || amount === null) return null

  return (
    <Button
      size='sm'
      variant='outline'
      className='h-9 gap-1.5 rounded-lg px-2.5 font-mono text-xs tabular-nums md:h-8'
      aria-label={balanceLabel}
      title={topUpLabel}
      render={<Link to='/wallet' />}
    >
      <WalletCards
        aria-hidden='true'
        className='text-muted-foreground size-3.5'
      />
      <span>{amount}</span>
      <span className='bg-foreground text-background -me-1 hidden items-center gap-0.5 rounded-md px-1.5 py-0.5 font-sans text-[11px] font-medium sm:inline-flex'>
        <Plus aria-hidden='true' className='size-3' />
        {topUpLabel}
      </span>
    </Button>
  )
}
