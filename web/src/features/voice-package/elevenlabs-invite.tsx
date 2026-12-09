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

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

import { inviteVoiceTeamMember } from './api'
import type { VoiceTeam } from './types'

type VoiceTeamInviteProps = {
  team: VoiceTeam
  onChanged: () => void
}

// The package's account owns an ElevenLabs workspace. A paid member may have
// their own account invited there, and the backend sends the invitation once
// the package has an account of its own.
export function VoiceTeamInvite(props: VoiceTeamInviteProps) {
  const { t } = useTranslation()
  const [email, setEmail] = useState(props.team.invite?.email ?? '')
  const invite = useMutation({
    mutationFn: () => inviteVoiceTeamMember(props.team.id, email.trim()),
    onSuccess: (data) => {
      if (data.invite?.status === 'sent' || data.invite?.status === 'joined') {
        toast.success(t('Invitation requested'))
      } else if (data.invite?.status === 'waiting') {
        toast.success(
          t(
            'Saved. The invitation goes out as soon as your package has its own workspace.'
          )
        )
      }
      props.onChanged()
    },
    onError: (error: unknown) => {
      toast.error(
        error instanceof Error ? error.message : t('Unable to send invitation')
      )
    },
  })
  const state = props.team.invite
  const failure =
    state?.status === 'failed' ? inviteFailureText(t, state.error) : ''
  let submitLabel = t('Invite my account')
  if (state?.status === 'sent' || state?.status === 'joined') {
    submitLabel = t('Send again')
  }
  if (invite.isPending) submitLabel = t('Inviting…')

  return (
    <section
      aria-label={t('Your ElevenLabs account')}
      className='space-y-3 rounded-2xl border border-dashed p-4 sm:p-5'
    >
      <div className='space-y-1'>
        <h4 className='font-medium'>{t('Your ElevenLabs account')}</h4>
        <p className='text-muted-foreground text-sm leading-relaxed'>
          {t(
            'Enter the email of your own ElevenLabs account. We invite it to the package workspace so you can use the package voices there directly.'
          )}
        </p>
      </div>

      {state?.status === 'sent' || state?.status === 'joined' ? (
        <p
          role='status'
          aria-live='polite'
          className='text-sm text-emerald-600 dark:text-emerald-400'
        >
          {state.status === 'joined'
            ? t('{{email}} is already in the workspace.', {
                email: state.email,
              })
            : t('An invitation is waiting at {{email}}.', {
                email: state.email,
              })}
        </p>
      ) : null}

      {state?.status === 'waiting' ? (
        <p
          role='status'
          aria-live='polite'
          className='text-muted-foreground text-sm'
        >
          {t(
            'Saved. The invitation goes out as soon as your package has its own workspace.'
          )}
        </p>
      ) : null}

      {failure ? (
        <p role='alert' className='text-destructive text-sm'>
          {failure}
        </p>
      ) : null}

      {state?.email ? (
        <p className='text-muted-foreground text-sm'>
          {t(
            'The invitation address cannot be changed after submission. Contact support if you entered it incorrectly.'
          )}
        </p>
      ) : null}

      <form
        className='flex flex-col gap-2 sm:flex-row'
        onSubmit={(event) => {
          event.preventDefault()
          invite.mutate()
        }}
      >
        <Input
          type='email'
          inputMode='email'
          autoComplete='email'
          value={email}
          maxLength={254}
          disabled={invite.isPending || Boolean(state?.email)}
          aria-label={t('ElevenLabs account email')}
          placeholder={t('you@example.com')}
          onChange={(event) => setEmail(event.target.value)}
        />
        <Button
          type='submit'
          disabled={invite.isPending || email.trim() === ''}
        >
          {submitLabel}
        </Button>
      </form>
    </section>
  )
}

function inviteFailureText(
  t: (key: string) => string,
  error: string | undefined
): string {
  if (error === 'invite_unavailable') {
    return t('The voice service is not answering. Try again in a minute.')
  }
  if (error === 'package_account_not_ready') {
    return t(
      'Your package workspace is not ready yet. Try again in a few minutes.'
    )
  }
  if (error === 'invite_forbidden') {
    return t(
      'The package account cannot send invitations. Please contact support.'
    )
  }
  return t('The invitation could not be sent. Check the address and try again.')
}
