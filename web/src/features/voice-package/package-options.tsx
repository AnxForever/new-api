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
import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { formatQuota } from '@/lib/format'

import { createVoiceTeam } from './api'
import { VoicePackageFacts } from './package-facts'
import type { VoicePackageOption } from './types'

const OPTION_TITLES: Record<number, string> = {
  1: 'Just for me',
  2: 'Split with 1 friend',
  3: 'Split with 2 friends',
}

type VoicePackageOptionsProps = {
  options: VoicePackageOption[]
  formHours: number
  periodLabel: string
  onBought: () => void
}

export function VoicePackageOptions(props: VoicePackageOptionsProps) {
  const { t } = useTranslation()
  const [picked, setPicked] = useState<VoicePackageOption | null>(null)

  const buy = useMutation({
    mutationFn: (option: VoicePackageOption) =>
      createVoiceTeam(option.size, option.share_quota, option.quote_version),
    onSuccess: (team) => {
      setPicked(null)
      if (team.status === 'active') {
        toast.success(t('Your voice package is ready'))
      } else if (team.status === 'provisioning') {
        toast.success(
          t('Payment received. Your dedicated account is being prepared.')
        )
      } else {
        toast.success(t('Your team is open. Send the link to your friends.'))
      }
      props.onBought()
    },
  })

  const confirmText = (option: VoicePackageOption) =>
    option.size === 1
      ? t('{{amount}} will be paid from your balance.', {
          amount: formatQuota(option.share_quota),
        })
      : t(
          'You pay your share of {{amount}} now and get an invite link. If the team is not full within {{hours}} hours, every share goes back to the wallet.',
          { amount: formatQuota(option.share_quota), hours: props.formHours }
        )

  return (
    <div className='grid gap-4 md:grid-cols-3'>
      {props.options.map((option) => (
        <section
          key={option.size}
          aria-label={t(OPTION_TITLES[option.size] ?? 'Voice package')}
          className='bg-card flex flex-col gap-4 rounded-2xl border p-5 sm:p-6'
        >
          <div className='space-y-1'>
            <h3 className='font-semibold'>
              {t(OPTION_TITLES[option.size] ?? 'Voice package')}
            </h3>
            <p className='text-3xl font-semibold tracking-tight tabular-nums'>
              {formatQuota(option.share_quota)}
            </p>
            <p className='text-muted-foreground text-xs'>
              {option.size === 1
                ? props.periodLabel
                : t('per person, {{period}}', { period: props.periodLabel })}
            </p>
          </div>
          <VoicePackageFacts
            chars={option.chars}
            cloneSlots={option.clone_slots}
          />
          <Button
            className='mt-auto'
            variant={option.size === 1 ? 'default' : 'outline'}
            onClick={() => setPicked(option)}
          >
            {option.size === 1 ? t('Buy') : t('Start a team')}
          </Button>
        </section>
      ))}
      <ConfirmDialog
        open={picked !== null}
        onOpenChange={(open) => !open && setPicked(null)}
        title={t((picked && OPTION_TITLES[picked.size]) ?? 'Voice package')}
        desc={picked ? confirmText(picked) : ''}
        confirmText={t('Pay')}
        isLoading={buy.isPending}
        handleConfirm={() => picked && buy.mutate(picked)}
      />
    </div>
  )
}
