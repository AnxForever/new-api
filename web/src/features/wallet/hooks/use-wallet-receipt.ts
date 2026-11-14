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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { getSelf } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { getUserBillingHistory, isApiSuccess } from '../api'
import {
  clearCheckoutMarker,
  loadCheckoutMarker,
  normalizeTradeNo,
  saveCheckoutMarker,
  walletReceiptStorageKey,
  type CheckoutMarker,
} from '../lib/checkout-receipt'
import type { CheckoutOpened, TopupRecord, UserWalletData } from '../types'

type ReceiptSnapshot = {
  scope: string
  user: UserWalletData | null
  records: TopupRecord[]
  marker: CheckoutMarker | null
  refreshing: boolean
  error: boolean
  checkedAt: number
}

function emptyReceiptSnapshot(scope: string): ReceiptSnapshot {
  return {
    scope,
    user: null,
    records: [],
    marker: null,
    refreshing: false,
    error: false,
    checkedAt: 0,
  }
}

export function useWalletReceipt() {
  const userId = useAuthStore((state) => state.auth.user?.id)
  const sessionId = useAuthStore((state) => state.auth.session?.sid)
  const owner = useMemo(
    () => (userId && sessionId ? { userId, sessionId } : null),
    [userId, sessionId]
  )
  const scope = owner ? `${owner.userId}:${owner.sessionId}` : ''
  const [snapshot, setSnapshot] = useState(() => emptyReceiptSnapshot(scope))
  const [visible, setVisible] = useState(
    () => document.visibilityState !== 'hidden'
  )
  const [pollingUntil, setPollingUntil] = useState(0)
  const active = useRef(true)
  const epoch = useRef(0)
  const requestId = useRef(0)
  const request = useRef<AbortController | null>(null)
  const marker = useRef<CheckoutMarker | null>(null)
  const storageKey = useRef<string | null>(null)
  const pollingStarted = useRef(false)
  const abortRead = useCallback(() => {
    request.current?.abort()
  }, [])

  const isCurrent = useCallback(() => {
    const auth = useAuthStore.getState().auth
    return (
      active.current &&
      Boolean(owner) &&
      auth.user?.id === owner?.userId &&
      auth.session?.sid === owner?.sessionId
    )
  }, [owner])

  const beginPollingWindow = useCallback(() => {
    pollingStarted.current = true
    setPollingUntil(Date.now() + 120_000)
  }, [])

  const refresh = useCallback(
    async (renewPolling = true): Promise<boolean> => {
      if (!owner || !isCurrent() || document.visibilityState === 'hidden') {
        return false
      }
      const generation = epoch.current
      const id = ++requestId.current
      request.current?.abort()
      const controller = new AbortController()
      request.current = controller
      if (renewPolling) beginPollingWindow()
      setSnapshot((previous) => ({
        ...(previous.scope === scope ? previous : emptyReceiptSnapshot(scope)),
        refreshing: true,
      }))
      const reference = marker.current
      const read = Promise.allSettled([
        getSelf(controller.signal),
        getUserBillingHistory(
          1,
          10,
          reference?.tradeNo ?? undefined,
          controller.signal
        ),
      ])
      let timedOut = false
      let timeout: number | undefined
      let onAbort: (() => void) | undefined
      const stopped = new Promise<'timeout' | 'cancel'>((resolve) => {
        onAbort = () => resolve(timedOut ? 'timeout' : 'cancel')
        controller.signal.addEventListener('abort', onAbort, { once: true })
        timeout = window.setTimeout(() => {
          timedOut = true
          controller.abort()
        }, 15_000)
      })
      let result: Awaited<typeof read> | 'timeout' | 'cancel'
      try {
        // Credential refresh and transport adapters can themselves be waiting.
        // The receipt UI must settle even if they do not honor AbortSignal.
        result = await Promise.race([read, stopped])
      } finally {
        window.clearTimeout(timeout)
        if (onAbort) controller.signal.removeEventListener('abort', onAbort)
      }
      if (
        !isCurrent() ||
        generation !== epoch.current ||
        id !== requestId.current
      ) {
        return false
      }
      if (typeof result === 'string' || controller.signal.aborted) {
        setSnapshot((previous) => ({
          ...previous,
          refreshing: false,
          error: result === 'timeout' || previous.error,
        }))
        return false
      }
      const [self, history] = result
      const selfData =
        self.status === 'fulfilled' &&
        self.value.success === true &&
        self.value.data?.id === owner.userId
          ? (self.value.data as UserWalletData)
          : null
      const items =
        history.status === 'fulfilled' &&
        isApiSuccess(history.value) &&
        Array.isArray(history.value.data?.items)
          ? history.value.data.items
          : null
      const ownRecords = items?.every(
        (item) =>
          item.user_id === owner.userId &&
          typeof item.trade_no === 'string' &&
          ['success', 'pending', 'expired', 'failed'].includes(item.status)
      )
        ? items
        : null
      // Keyword search is fuzzy. Only equality with our site's exact order
      // reference can establish that this checkout was credited.
      const matched = reference?.tradeNo
        ? ownRecords?.find((item) => item.trade_no === reference.tradeNo)
        : null
      if (matched && matched.status !== 'pending') {
        clearCheckoutMarker(storageKey.current)
        setPollingUntil(0)
      }
      const hasPending = reference?.tradeNo
        ? !matched || matched.status === 'pending'
        : Boolean(reference) ||
          ownRecords?.some((item) => item.status === 'pending')
      if (hasPending && !pollingStarted.current) beginPollingWindow()
      setSnapshot((previous) => {
        const current =
          previous.scope === scope ? previous : emptyReceiptSnapshot(scope)
        return {
          ...current,
          user: selfData ?? current.user,
          records: ownRecords ?? current.records,
          marker: reference,
          refreshing: false,
          error: !selfData || !ownRecords,
          checkedAt: selfData && ownRecords ? Date.now() : current.checkedAt,
        }
      })
      return Boolean(selfData && ownRecords)
    },
    [beginPollingWindow, isCurrent, owner, scope]
  )

  useEffect(() => {
    active.current = true
    const generation = ++epoch.current
    marker.current = null
    storageKey.current = null
    pollingStarted.current = false
    setPollingUntil(0)
    setSnapshot(emptyReceiptSnapshot(scope))
    const unsubscribe = useAuthStore.subscribe(() => {
      if (!isCurrent()) {
        abortRead()
        clearCheckoutMarker(storageKey.current)
      }
    })
    if (owner) {
      void (async () => {
        const key = await walletReceiptStorageKey(owner)
        if (!isCurrent() || generation !== epoch.current) return
        storageKey.current = key
        marker.current = marker.current ?? loadCheckoutMarker(key)
        setSnapshot((previous) => ({ ...previous, marker: marker.current }))
        await refresh(false)
      })()
    }
    return () => {
      active.current = false
      epoch.current = generation + 1
      abortRead()
      unsubscribe()
    }
  }, [abortRead, isCurrent, owner, refresh, scope])

  useEffect(() => {
    const onVisibility = () => {
      const shown = document.visibilityState !== 'hidden'
      setVisible(shown)
      if (shown) void refresh(true)
      else abortRead()
    }
    const onFocus = () => {
      if (document.visibilityState !== 'hidden') void refresh(true)
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('focus', onFocus)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('focus', onFocus)
    }
  }, [abortRead, refresh])

  const current =
    snapshot.scope === scope ? snapshot : emptyReceiptSnapshot(scope)
  const matchedOrder = current.marker?.tradeNo
    ? current.records.find((item) => item.trade_no === current.marker?.tradeNo)
    : undefined
  const pending = current.marker?.tradeNo
    ? !matchedOrder || matchedOrder.status === 'pending'
    : Boolean(current.marker) ||
      current.records.some((item) => item.status === 'pending')
  useEffect(() => {
    if (!visible || pollingUntil === 0) return
    const timeout = window.setTimeout(
      () => {
        setPollingUntil(0)
        abortRead()
      },
      Math.max(0, pollingUntil - Date.now())
    )
    return () => window.clearTimeout(timeout)
  }, [abortRead, pollingUntil, visible])

  useEffect(() => {
    if (!visible || !pending || current.refreshing || pollingUntil === 0) return
    const timeout = window.setTimeout(
      () => {
        if (Date.now() >= pollingUntil) setPollingUntil(0)
        else void refresh(false)
      },
      Math.min(5_000, Math.max(0, pollingUntil - Date.now()))
    )
    return () => window.clearTimeout(timeout)
  }, [current.refreshing, pending, pollingUntil, refresh, visible])

  const beforeCheckoutOpen = useCallback(
    async (reference: CheckoutOpened): Promise<boolean> => {
      if (!owner || !isCurrent()) return false
      const generation = epoch.current
      const key = storageKey.current ?? (await walletReceiptStorageKey(owner))
      if (!isCurrent() || generation !== epoch.current) return false
      storageKey.current = key
      const next = {
        tradeNo: normalizeTradeNo(reference.tradeNo),
        startedAt: Date.now(),
      }
      marker.current = next
      saveCheckoutMarker(key, next)
      beginPollingWindow()
      setSnapshot((previous) => ({
        ...(previous.scope === scope ? previous : emptyReceiptSnapshot(scope)),
        marker: next,
      }))
      void refresh(false)
      return true
    },
    [beginPollingWindow, isCurrent, owner, refresh, scope]
  )

  return {
    ...current,
    matchedOrder,
    pending,
    refresh,
    beforeCheckoutOpen,
    available: Boolean(owner),
    autoChecking: visible && pending && pollingUntil > 0,
    loadingBalance: current.user === null,
  }
}
