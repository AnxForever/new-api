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
export type WalletReceiptOwner = { userId: number; sessionId: string }
export type CheckoutMarker = { tradeNo: string | null; startedAt: number }

const MAX_MARKER_AGE_MS = 30 * 60 * 1000

export function normalizeTradeNo(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return /^[A-Za-z0-9_-]{1,255}$/.test(text) ? text : null
}

/** Do not put the login session id or a credential into Web Storage. */
export async function walletReceiptStorageKey(
  owner: WalletReceiptOwner
): Promise<string | null> {
  try {
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(owner.sessionId)
    )
    const hash = [...new Uint8Array(digest)]
      .map((value) => value.toString(16).padStart(2, '0'))
      .join('')
    return `wallet-receipt:v1:${owner.userId}:${hash}`
  } catch {
    return null
  }
}

export function clearCheckoutMarker(key: string | null): void {
  if (!key) return
  try {
    window.sessionStorage.removeItem(key)
  } catch {
    /* Storage can be blocked. */
  }
}

export function loadCheckoutMarker(key: string | null): CheckoutMarker | null {
  if (!key) return null
  try {
    const raw = window.sessionStorage.getItem(key)
    if (!raw) return null
    if (raw.length > 600) throw new Error('Invalid marker')
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Invalid marker')
    }
    const marker = value as Record<string, unknown>
    if (
      Object.keys(marker).some(
        (name) => name !== 'tradeNo' && name !== 'startedAt'
      )
    ) {
      throw new Error('Invalid marker')
    }
    if (
      marker.tradeNo !== null &&
      normalizeTradeNo(marker.tradeNo) !== marker.tradeNo
    ) {
      throw new Error('Invalid order reference')
    }
    if (
      typeof marker.startedAt !== 'number' ||
      !Number.isSafeInteger(marker.startedAt) ||
      marker.startedAt <= 0 ||
      marker.startedAt > Date.now() ||
      Date.now() - marker.startedAt > MAX_MARKER_AGE_MS
    ) {
      throw new Error('Expired marker')
    }
    return {
      tradeNo: marker.tradeNo as string | null,
      startedAt: marker.startedAt,
    }
  } catch {
    clearCheckoutMarker(key)
    return null
  }
}

export function saveCheckoutMarker(
  key: string | null,
  marker: CheckoutMarker
): void {
  if (!key) return
  try {
    window.sessionStorage.setItem(
      key,
      JSON.stringify({ tradeNo: marker.tradeNo, startedAt: marker.startedAt })
    )
  } catch {
    /* Keep the in-memory reference only. */
  }
}
