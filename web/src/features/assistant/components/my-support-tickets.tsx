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
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@/components/empty-state'
import { useAuthStore } from '@/stores/auth-store'

import { mySupportQueryKey } from '../api'
import { MySupportTicketDetail } from './my-support-ticket-detail'
import { MySupportTicketList } from './my-support-ticket-list'

function MySupportTicketView(props: {
  userId: number
  sessionId: string
  initialTicketId?: string | null
}) {
  const queryClient = useQueryClient()
  const [ticketId, setTicketId] = useState<string | null>(
    props.initialTicketId ?? null
  )
  const [visible, setVisible] = useState(
    () => document.visibilityState !== 'hidden'
  )
  const queryPrefix = useMemo(
    () => mySupportQueryKey(props.userId, props.sessionId),
    [props.userId, props.sessionId]
  )

  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  useEffect(() => {
    if (!visible) void queryClient.cancelQueries({ queryKey: queryPrefix })
  }, [queryClient, queryPrefix, visible])

  if (ticketId) {
    return (
      <MySupportTicketDetail
        ticketId={ticketId}
        queryPrefix={queryPrefix}
        visible={visible}
        onBack={() => setTicketId(null)}
      />
    )
  }
  return (
    <MySupportTicketList
      queryPrefix={queryPrefix}
      visible={visible}
      onSelect={setTicketId}
    />
  )
}

export function MySupportTickets(props: { initialTicketId?: string | null }) {
  const { t } = useTranslation()
  const userId = useAuthStore((state) => state.auth.user?.id)
  const sessionId = useAuthStore((state) => state.auth.session?.sid)
  if (!userId || !sessionId) {
    return (
      <EmptyState
        className='min-h-36'
        title={t('Sign in to view your support requests')}
      />
    )
  }
  return (
    <MySupportTicketView
      key={`${userId}:${sessionId}`}
      userId={userId}
      sessionId={sessionId}
      initialTicketId={props.initialTicketId}
    />
  )
}
