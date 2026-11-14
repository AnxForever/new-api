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
import { useCallback, useEffect, useRef } from 'react'

import { useAuthStore } from '@/stores/auth-store'

import type { BeforeCheckoutOpen, CheckoutOpened } from '../types'

export function useCheckoutLifecycle(beforeOpen?: BeforeCheckoutOpen) {
  const mounted = useRef(true)
  const requests = useRef(
    new Map<AbortController, { userId: number; sessionId: string }>()
  )

  useEffect(() => {
    const currentRequests = requests.current
    mounted.current = true
    const unsubscribe = useAuthStore.subscribe((state) => {
      for (const [controller, owner] of currentRequests) {
        if (
          state.auth.user?.id !== owner.userId ||
          state.auth.session?.sid !== owner.sessionId
        ) {
          controller.abort()
        }
      }
    })
    return () => {
      mounted.current = false
      unsubscribe()
      for (const controller of currentRequests.keys()) controller.abort()
      currentRequests.clear()
    }
  }, [])

  return useCallback(() => {
    const auth = useAuthStore.getState().auth
    const userId = auth.user?.id
    const sessionId = auth.session?.sid
    if (!mounted.current || !userId || !sessionId) return null
    const controller = new AbortController()
    requests.current.set(controller, { userId, sessionId })
    const isCurrent = () => {
      const current = useAuthStore.getState().auth
      return (
        mounted.current &&
        !controller.signal.aborted &&
        current.user?.id === userId &&
        current.session?.sid === sessionId
      )
    }
    return {
      signal: controller.signal,
      isCurrent,
      approve: async (reference: CheckoutOpened) => {
        if (!isCurrent()) return false
        const allowed = await beforeOpen?.(reference)
        return allowed !== false && isCurrent()
      },
      finish: () => requests.current.delete(controller),
    }
  }, [beforeOpen])
}
