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

import { api } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'
import { ROLE } from '@/lib/roles'
import { useAuthStore } from '@/stores/auth-store'

/**
 * A user only writes a support ticket from the assistant's handoff button, so
 * every open ticket is a person waiting on a reply. The count is polled while
 * the dashboard is open — that is the "someone is asking" reminder the owner
 * asked for, next to the email alert.
 */
export const OPEN_SUPPORT_TICKETS_QUERY_KEY = ['support-open-tickets'] as const

export async function countOpenSupportTickets(): Promise<number> {
  const res = await api.get('/api/assistant/support/tickets', {
    params: { status: 'open', p: 1, page_size: 1 },
  })
  const body = requireServerSuccess(res.data) as {
    data?: { total?: number }
  }
  const total = body.data?.total
  return typeof total === 'number' ? total : 0
}

export function useOpenSupportTickets() {
  const isAdmin = useAuthStore(
    (state) => (state.auth.user?.role ?? 0) >= ROLE.ADMIN
  )
  return useQuery({
    queryKey: OPEN_SUPPORT_TICKETS_QUERY_KEY,
    queryFn: countOpenSupportTickets,
    enabled: isAdmin,
    refetchInterval: 60_000,
    meta: { errorToast: false },
  })
}

/** The sidebar badge text, or undefined when nothing is waiting. */
export function useOpenSupportTicketBadge(): string | undefined {
  const count = useOpenSupportTickets().data ?? 0
  return count > 0 ? String(count) : undefined
}
