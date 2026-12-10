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
import { formatQuota, formatTimestampToDate } from '@/lib/format'

import { cancelVoiceTeam, renewVoiceTeam } from './api'
import { VoicePackageFacts } from './package-facts'
import type { VoiceTeam } from './types'

type VoiceTeamLifecycleActionsProps = {
  team: VoiceTeam
  onChanged: () => void
}

export function VoiceTeamLifecycleActions(
  props: VoiceTeamLifecycleActionsProps
) {
  const { t } = useTranslation()
  const [confirming, setConfirming] = useState<'cancel' | 'renew' | null>(null)
  const quote = props.team.renewal_quote

  const cancel = useMutation({
    mutationFn: () => cancelVoiceTeam(props.team.id),
    onSuccess: () => {
      setConfirming(null)
      toast.success(t('Voice package cancelled and refunded to your wallet'))
      props.onChanged()
    },
  })

  const renew = useMutation({
    mutationFn: () =>
      renewVoiceTeam(
        props.team.id,
        quote?.share_quota ?? 0,
        quote?.quote_version
      ),
    onSuccess: (team) => {
      setConfirming(null)
      toast.success(
        team.status === 'queued'
          ? t('Next period paid. It starts when the current period ends.')
          : t('Renewal opened. Send the link to your original team members.')
      )
      props.onChanged()
    },
  })

  return (
    <div className='space-y-3'>
      {props.team.status === 'provisioning' ? (
        <p role='status' className='text-muted-foreground text-sm'>
          {t(
            'Payment received. Your dedicated ElevenLabs account is being prepared; the paid period starts when it is ready.'
          )}
        </p>
      ) : null}

      {props.team.status === 'queued' ? (
        <p role='status' className='text-muted-foreground text-sm'>
          {t('The next period is fully paid and starts on {{date}}.', {
            date: formatTimestampToDate(
              props.team.next_start_time || props.team.end_time
            ),
          })}
        </p>
      ) : null}

      {props.team.can_renew && quote ? (
        <section className='space-y-3 rounded-2xl border border-dashed p-4 sm:p-5'>
          <div className='space-y-1'>
            <h4 className='font-medium'>{t('Renew with the original team')}</h4>
            <p className='text-muted-foreground text-sm'>
              {t(
                'Your share is {{amount}}. The current period stays active until every original member pays; otherwise renewal payments are refunded.'
              )}
            </p>
          </div>
          <VoicePackageFacts
            chars={quote.chars}
            cloneSlots={quote.clone_slots}
          />
          <Button onClick={() => setConfirming('renew')}>
            {t('Renew this package')}
          </Button>
        </section>
      ) : null}

      <div className='flex flex-wrap gap-2'>
        {props.team.can_cancel ? (
          <Button variant='outline' onClick={() => setConfirming('cancel')}>
            {t('Cancel and refund')}
          </Button>
        ) : null}
      </div>

      <ConfirmDialog
        open={confirming === 'cancel'}
        onOpenChange={(open) => !open && setConfirming(null)}
        title={t('Cancel this voice package?')}
        desc={t(
          'Every paid share returns to the wallet. This cannot be undone once activation starts.'
        )}
        confirmText={t('Cancel and refund')}
        isLoading={cancel.isPending}
        handleConfirm={() => cancel.mutate()}
      />
      <ConfirmDialog
        open={confirming === 'renew'}
        onOpenChange={(open) => !open && setConfirming(null)}
        title={t('Open the next period?')}
        desc={
          quote
            ? t('{{amount}} will be paid from your balance now.', {
                amount: formatQuota(quote.share_quota),
              })
            : ''
        }
        confirmText={t('Pay and open renewal')}
        isLoading={renew.isPending}
        handleConfirm={() => renew.mutate()}
      />
    </div>
  )
}
