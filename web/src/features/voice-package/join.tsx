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
import { Link, useNavigate } from '@tanstack/react-router'
import { AxiosError } from 'axios'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import { Button } from '@/components/ui/button'
import { formatQuota, formatTimestampToDate } from '@/lib/format'

import {
  getVoiceTeamInvite,
  joinVoiceTeam,
  VOICE_PACKAGE_QUERY_KEY,
} from './api'
import { VoicePackageFacts } from './package-facts'
import { VoiceTeamSeats } from './team-seats'

export function VoiceTeamJoinPage(props: { code: string }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = useState(false)
  const invite = useQuery({
    queryKey: [...VOICE_PACKAGE_QUERY_KEY, 'invite', props.code],
    queryFn: () => getVoiceTeamInvite(props.code),
    retry: false,
    refetchOnWindowFocus: true,
    refetchInterval: (query) =>
      query.state.data?.status === 'forming' ? 5000 : false,
    meta: { errorToast: false },
  })

  const join = useMutation({
    mutationFn: () => joinVoiceTeam(props.code),
    onSuccess: (team) => {
      setConfirming(false)
      let message = t('You are in. The package starts once every seat is paid.')
      if (team.status === 'active') {
        message = t('The team is full and your voice package is ready')
      } else if (team.status === 'provisioning') {
        message = t(
          'Payment received. Your dedicated account is being prepared.'
        )
      } else if (team.status === 'queued') {
        message = t('The next period is fully paid')
      }
      toast.success(message)
      void queryClient.invalidateQueries({ queryKey: VOICE_PACKAGE_QUERY_KEY })
      void queryClient.invalidateQueries({
        queryKey: ['creator-studio', 'balance'],
      })
      void navigate({ to: '/voice-studio/package' })
    },
  })

  const backLink = (
    <Button variant='outline' render={<Link to='/voice-studio/package' />}>
      {t('See voice packages')}
    </Button>
  )

  const body = () => {
    if (invite.isPending) return <LoadingState />
    if (invite.isError) {
      const status =
        invite.error instanceof AxiosError
          ? invite.error.response?.status
          : undefined
      const invalid =
        status === 400 ||
        status === 404 ||
        (invite.error instanceof Error &&
          invite.error.message === 'This invite link is not valid')
      return (
        <ErrorState
          title={
            invalid
              ? t('This invite link is not valid')
              : t('Unable to load this invite')
          }
          description={
            invalid
              ? t('Ask your friend to send the link again.')
              : t('Check your connection or ask for a new link.')
          }
          action={
            invalid ? (
              backLink
            ) : (
              <div className='flex flex-wrap gap-2'>
                <Button variant='outline' onClick={() => void invite.refetch()}>
                  {t('Retry')}
                </Button>
                {backLink}
              </div>
            )
          }
        />
      )
    }
    const data = invite.data
    const leader = data.members.find((member) => member.is_leader)
    const open = data.status === 'forming'
    const full = data.members.length >= data.size
    const canJoin = data.can_join !== false && open && !full
    const renewal = Boolean(data.previous_team_id)

    return (
      <section className='bg-card space-y-5 rounded-2xl border p-5 sm:p-6'>
        <div className='space-y-1'>
          <h2 className='text-lg font-semibold'>
            {renewal
              ? t('{{name}} invited you to renew the voice package', {
                  name: leader?.name ?? t('A friend'),
                })
              : t('{{name}} invited you to share a voice package', {
                  name: leader?.name ?? t('A friend'),
                })}
          </h2>
          <p className='text-muted-foreground text-sm'>
            {t('A team of {{size}}; your share is {{amount}}.', {
              size: data.size,
              amount: formatQuota(data.share_quota),
            })}
          </p>
        </div>
        <VoicePackageFacts chars={data.chars} cloneSlots={data.clone_slots} />
        <VoiceTeamSeats size={data.size} members={data.members} open={open} />

        {data.joined ? (
          <div className='space-y-3'>
            <p className='text-sm'>{t('You are already in this team')}</p>
            {backLink}
          </div>
        ) : null}

        {!data.joined && !canJoin ? (
          <div className='space-y-3'>
            <p className='text-sm'>
              {data.can_join_reason
                ? t(data.can_join_reason)
                : t('This team is no longer taking members')}
            </p>
            {backLink}
          </div>
        ) : null}

        {!data.joined && canJoin ? (
          <div className='space-y-2'>
            <Button onClick={() => setConfirming(true)}>
              {t('Join and pay my share')}
            </Button>
            <p className='text-muted-foreground text-xs'>
              {t(
                'If the team is not full by {{date}}, your share goes back to your wallet.',
                { date: formatTimestampToDate(data.form_deadline) }
              )}
            </p>
            <ConfirmDialog
              open={confirming}
              onOpenChange={setConfirming}
              title={t('Join this team?')}
              desc={t('{{amount}} will be paid from your balance.', {
                amount: formatQuota(data.share_quota),
              })}
              confirmText={t('Pay')}
              isLoading={join.isPending}
              handleConfirm={() => join.mutate()}
            />
          </div>
        ) : null}
      </section>
    )
  }

  return (
    <div className='min-h-0 flex-1 overflow-auto px-4 pb-16 sm:px-8'>
      <div className='mx-auto w-full max-w-xl space-y-6 pt-8 lg:pt-14'>
        <h1 className='text-2xl font-semibold tracking-tight sm:text-3xl'>
          {t('Voice package')}
        </h1>
        {body()}
      </div>
    </div>
  )
}
