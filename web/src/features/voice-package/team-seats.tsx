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
import { Crown, UserRound } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { cn } from '@/lib/utils'

import type { VoiceTeamMember } from './types'

type VoiceTeamSeatsProps = {
  size: number
  members: VoiceTeamMember[]
  /** Whether empty seats can still be taken. */
  open: boolean
}

/** The team's seats in join order, with the empty ones still to fill. */
export function VoiceTeamSeats(props: VoiceTeamSeatsProps) {
  const { t } = useTranslation()
  const joined = props.members.length
  const emptySeats = Array.from(
    { length: Math.max(0, props.size - joined) },
    (_, offset) => joined + offset + 1
  )

  return (
    <ul aria-label={t('Team members')} className='flex flex-wrap gap-2'>
      {props.members.map((member) => (
        <li
          key={`${member.joined_at}-${member.name}`}
          className={cn(
            'bg-muted/40 flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm',
            member.is_self && 'border-foreground/30'
          )}
        >
          {member.is_leader ? (
            <Crown aria-hidden='true' className='size-3.5 text-amber-600' />
          ) : (
            <UserRound
              aria-hidden='true'
              className='text-muted-foreground size-3.5'
            />
          )}
          <span>{member.name}</span>
          {member.is_self ? (
            <span className='text-muted-foreground text-xs'>({t('you')})</span>
          ) : null}
          {member.is_leader ? (
            <span className='sr-only'>{t('Team leader')}</span>
          ) : null}
        </li>
      ))}
      {emptySeats.map((seat) => (
        <li
          key={seat}
          className='text-muted-foreground rounded-full border border-dashed px-3 py-1 text-sm'
        >
          {props.open ? t('Waiting for a friend') : t('Empty seat')}
        </li>
      ))}
    </ul>
  )
}
