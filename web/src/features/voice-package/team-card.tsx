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
import { CopyButton } from '@/components/copy-button'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { formatQuota, formatTimestampToDate } from '@/lib/format'

import { upgradeVoiceTeam, voiceTeamInviteUrl } from './api'
import { VoiceTeamInvite } from './elevenlabs-invite'
import { VoicePackageFacts } from './package-facts'
import { VoicePackageKeysCard } from './package-keys'
import { VoiceTeamLifecycleActions } from './team-actions'
import { VoiceTeamSeats } from './team-seats'
import type { VoiceTeam, VoiceTeamStatus } from './types'

const STATUS_LABELS: Record<VoiceTeamStatus, string> = {
  forming: 'Waiting for friends',
  provisioning: 'Preparing your account',
  queued: 'Next period paid',
  active: 'In use',
  expired: 'Ended',
  refunded: 'Refunded',
}

type VoiceTeamCardProps = {
  team: VoiceTeam
  /** The full price, so the leader sees what stopping the wait costs. */
  soloQuota?: number
  onChanged: () => void
}

export function VoiceTeamCard(props: VoiceTeamCardProps) {
  const { t } = useTranslation()
  const [confirming, setConfirming] = useState(false)
  const team = props.team
  const forming = team.status === 'forming' && !team.refunded
  const inviteUrl = team.invite_code ? voiceTeamInviteUrl(team.invite_code) : ''
  const extraQuota =
    team.upgrade_quota ??
    (props.soloQuota != null
      ? Math.max(0, props.soloQuota - team.share_quota)
      : null)

  const upgrade = useMutation({
    mutationFn: () => upgradeVoiceTeam(team.id),
    onSuccess: (team) => {
      setConfirming(false)
      toast.success(
        team.status === 'provisioning'
          ? t('Payment received. Your dedicated account is being prepared.')
          : t('Your voice package is ready')
      )
      props.onChanged()
    },
  })

  const title =
    team.size === 1
      ? t('Your voice package')
      : t('Team of {{size}}', { size: team.size })
  const status = team.refunded ? 'refunded' : team.status

  return (
    <section
      aria-label={title}
      className='bg-card space-y-4 rounded-2xl border p-5 sm:p-6'
    >
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <h3 className='text-lg font-semibold'>{title}</h3>
        <Badge
          variant={
            status === 'forming' ||
            status === 'provisioning' ||
            status === 'queued'
              ? 'warning'
              : 'outline'
          }
        >
          {t(STATUS_LABELS[status])}
        </Badge>
      </div>

      <VoicePackageFacts chars={team.chars} cloneSlots={team.clone_slots} />

      {team.size > 1 ? (
        <VoiceTeamSeats
          size={team.size}
          members={team.members}
          open={forming}
        />
      ) : null}

      {status === 'active' ? (
        <>
          <p className='text-muted-foreground text-sm'>
            {t('Good until {{date}}', {
              date: formatTimestampToDate(team.end_time),
            })}
          </p>
          {team.dedicated ? (
            <VoicePackageKeysCard />
          ) : (
            <p role='status' className='text-muted-foreground text-sm'>
              {t(
                'Your dedicated account is still being prepared. Package keys will be available when it is ready.'
              )}
            </p>
          )}
        </>
      ) : null}

      {forming && inviteUrl ? (
        <div className='space-y-2'>
          <p className='text-muted-foreground text-sm leading-relaxed'>
            {t(
              'Send this link to your friends. The package starts once all {{size}} seats are paid; if not by {{date}}, everyone gets their share back.',
              {
                size: team.size,
                date: formatTimestampToDate(team.form_deadline),
              }
            )}
          </p>
          <div className='flex items-center gap-2'>
            <Input
              readOnly
              value={inviteUrl}
              aria-label={t('Invite link')}
              className='font-mono text-xs'
              onFocus={(event) => event.currentTarget.select()}
            />
            <CopyButton
              value={inviteUrl}
              variant='outline'
              aria-label={t('Copy invite link')}
            />
          </div>
        </div>
      ) : null}

      {!team.refunded &&
      !team.previous_team_id &&
      (forming || status === 'active' || status === 'provisioning') ? (
        <VoiceTeamInvite team={team} onChanged={props.onChanged} />
      ) : null}

      {!team.refunded &&
      (forming ||
        status === 'provisioning' ||
        status === 'queued' ||
        status === 'active') ? (
        <VoiceTeamLifecycleActions team={team} onChanged={props.onChanged} />
      ) : null}

      {forming &&
      team.is_leader &&
      (team.can_upgrade ?? true) &&
      extraQuota != null ? (
        <>
          <Button variant='outline' onClick={() => setConfirming(true)}>
            {t('Pay the rest and start now')}
          </Button>
          <ConfirmDialog
            open={confirming}
            onOpenChange={setConfirming}
            title={t('Start without waiting?')}
            desc={t(
              'You pay {{amount}} more and the whole package is yours. Friends who already joined get their share back.',
              { amount: formatQuota(extraQuota) }
            )}
            confirmText={t('Pay and start')}
            isLoading={upgrade.isPending}
            handleConfirm={() => upgrade.mutate()}
          />
        </>
      ) : null}
    </section>
  )
}
