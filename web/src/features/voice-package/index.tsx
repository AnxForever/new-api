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
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { TFunction } from 'i18next'
import { Gift } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@/components/empty-state'
import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'

import { getVoicePackage, VOICE_PACKAGE_QUERY_KEY } from './api'
import { VoicePackageOptions } from './package-options'
import { VoiceTeamCard } from './team-card'
import type { VoicePackage } from './types'

// The studio's balance chip, refreshed after a purchase or a refund.
const CREATOR_BALANCE_QUERY_KEY = ['creator-studio', 'balance'] as const

function periodLabel(t: TFunction, plan: VoicePackage['plan']): string {
  if (!plan) return ''
  const n = plan.duration_value
  switch (plan.duration_unit) {
    case 'year':
      return n === 1 ? t('for a year') : t('for {{n}} years', { n })
    case 'day':
      return n === 1 ? t('for a day') : t('for {{n}} days', { n })
    case 'custom':
      return t('for {{n}} days', {
        n: Math.max(1, Math.round(plan.custom_seconds / 86400)),
      })
    default:
      return n === 1 ? t('for a month') : t('for {{n}} months', { n })
  }
}

export function VoicePackagePage() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: VOICE_PACKAGE_QUERY_KEY,
    queryFn: getVoicePackage,
    refetchOnWindowFocus: true,
    refetchInterval: (query) => {
      const teams = query.state.data?.teams ?? []
      return teams.some((team) =>
        ['forming', 'provisioning', 'queued'].includes(team.status)
      )
        ? 5000
        : false
    },
  })

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: VOICE_PACKAGE_QUERY_KEY })
    void queryClient.invalidateQueries({ queryKey: CREATOR_BALANCE_QUERY_KEY })
  }

  const body = () => {
    if (query.isPending) return <LoadingState />
    if (query.isError) {
      return <ErrorState onRetry={() => void query.refetch()} />
    }
    const data = query.data
    const live = data.teams.filter(
      (team) =>
        !team.refunded &&
        (team.status === 'forming' ||
          team.status === 'provisioning' ||
          team.status === 'queued' ||
          team.status === 'active')
    )
    const past = data.teams.filter((team) => !live.includes(team))
    const soloQuota = data.options.find(
      (option) => option.size === 1
    )?.share_quota

    return (
      <div className='space-y-10'>
        {live.length > 0 ? (
          <div className='space-y-4'>
            {live.map((team) => (
              <VoiceTeamCard
                key={team.id}
                team={team}
                soloQuota={soloQuota}
                onChanged={refresh}
              />
            ))}
          </div>
        ) : null}

        {live.length === 0 && data.on_sale ? (
          <VoicePackageOptions
            options={data.options}
            formHours={data.form_hours}
            periodLabel={periodLabel(t, data.plan)}
            onBought={refresh}
          />
        ) : null}

        {live.length === 0 && !data.on_sale ? (
          <EmptyState
            icon={Gift}
            title={t('Voice packages are not on sale yet')}
            description={t('Check back soon.')}
          />
        ) : null}

        {past.length > 0 ? (
          <div className='space-y-4'>
            <h2 className='text-muted-foreground text-sm font-medium'>
              {t('Earlier packages')}
            </h2>
            {past.map((team) => (
              <VoiceTeamCard key={team.id} team={team} onChanged={refresh} />
            ))}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className='min-h-0 flex-1 overflow-auto px-4 pb-16 sm:px-8'>
      <div className='mx-auto w-full max-w-[1130px] space-y-8 pt-8 lg:pt-14'>
        <header className='anx-rise max-w-2xl space-y-2.5'>
          <h1 className='text-3xl leading-tight font-semibold tracking-tight sm:text-4xl'>
            {t('Voice package')}
          </h1>
          <p className='text-muted-foreground text-sm leading-relaxed text-pretty sm:text-base'>
            {t(
              'More room for the voices you love: dedicated official voice slots and a month of characters, with package-only API keys for your own apps. Split it with one or two friends and each of you pays less.'
            )}
          </p>
        </header>
        {body()}
      </div>
    </div>
  )
}
