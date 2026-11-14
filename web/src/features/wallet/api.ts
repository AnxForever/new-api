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
import { CanceledError, type AxiosResponse } from 'axios'

import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import type {
  PaymentRequest,
  AmountRequest,
  AffiliateTransferRequest,
  ApiResponse,
  TopupInfoResponse,
  AmountResponse,
  PaymentResponse,
  StripePaymentResponse,
  AffiliateCodeResponse,
  AffiliateTransferResponse,
  BillingHistoryResponse,
  CompleteOrderRequest,
  CreemPaymentRequest,
  CreemPaymentResponse,
  WaffoPaymentRequest,
  WaffoPaymentResponse,
  WaffoPancakePaymentRequest,
  WaffoPancakePaymentResponse,
} from './types'

// ============================================================================
// Wallet API Functions
// ============================================================================

/**
 * Checkout creation is a single write tied to its initiating login session.
 * Refresh credentials before dispatch, never replay the write after a 401,
 * and abort when the caller closes or switches account during any await.
 */
async function postCheckoutRequest<T>(
  path: string,
  request: unknown,
  signal?: AbortSignal
): Promise<AxiosResponse<T>> {
  const auth = useAuthStore.getState().auth
  const userId = auth.user?.id
  const sessionId = auth.session?.sid
  if (!userId || !sessionId) {
    throw new CanceledError('Checkout session unavailable')
  }
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal?.aborted) abort()
  signal?.addEventListener('abort', abort, { once: true })
  const isCurrent = () => {
    const current = useAuthStore.getState().auth
    return current.user?.id === userId && current.session?.sid === sessionId
  }
  const unsubscribe = useAuthStore.subscribe(() => {
    if (!isCurrent()) abort()
  })
  try {
    if (controller.signal.aborted) throw new CanceledError()
    const response = await api.post<T>(path, request, {
      skipBusinessError: true,
      singleUseAuthorization: true,
      signal: controller.signal,
    })
    if (!isCurrent() || controller.signal.aborted) throw new CanceledError()
    return response
  } finally {
    unsubscribe()
    signal?.removeEventListener('abort', abort)
  }
}

/**
 * Check if API response is successful
 */
export function isApiSuccess(response: ApiResponse): boolean {
  return response.success === true || response.message === 'success'
}

/**
 * Get topup configuration info
 */
export async function getTopupInfo(): Promise<TopupInfoResponse> {
  const res = await api.get('/api/user/topup/info')
  return res.data
}

/**
 * Calculate payment amount for regular payment
 */
export async function calculateAmount(
  request: AmountRequest
): Promise<AmountResponse> {
  const res = await api.post('/api/user/amount', request, {
    skipBusinessError: true,
  } as Record<string, unknown>)
  return res.data
}

/**
 * Calculate payment amount for Stripe payment
 */
export async function calculateStripeAmount(
  request: AmountRequest
): Promise<AmountResponse> {
  const res = await api.post('/api/user/stripe/amount', request, {
    skipBusinessError: true,
  } as Record<string, unknown>)
  return res.data
}

/**
 * Calculate payment amount for Waffo payment
 */
export async function calculateWaffoAmount(
  request: AmountRequest
): Promise<AmountResponse> {
  const res = await api.post('/api/user/waffo/amount', request, {
    skipBusinessError: true,
  } as Record<string, unknown>)
  return res.data
}

/**
 * Request regular payment
 */
export async function requestPayment(
  request: PaymentRequest,
  signal?: AbortSignal
): Promise<PaymentResponse> {
  const res = await postCheckoutRequest<PaymentResponse>(
    '/api/user/pay',
    request,
    signal
  )
  return {
    ...res.data,
    url: res.data.url || (res as unknown as { url?: string }).url,
  }
}

/**
 * Request Stripe payment
 */
export async function requestStripePayment(
  request: PaymentRequest,
  signal?: AbortSignal
): Promise<StripePaymentResponse> {
  const res = await postCheckoutRequest<StripePaymentResponse>(
    '/api/user/stripe/pay',
    request,
    signal
  )
  return res.data
}

/**
 * Request Creem payment
 */
export async function requestCreemPayment(
  request: CreemPaymentRequest,
  signal?: AbortSignal
): Promise<CreemPaymentResponse> {
  const res = await postCheckoutRequest<CreemPaymentResponse>(
    '/api/user/creem/pay',
    request,
    signal
  )
  return res.data
}

/**
 * Request Waffo payment
 */
export async function requestWaffoPayment(
  request: WaffoPaymentRequest,
  signal?: AbortSignal
): Promise<WaffoPaymentResponse> {
  const res = await postCheckoutRequest<WaffoPaymentResponse>(
    '/api/user/waffo/pay',
    request,
    signal
  )
  return res.data
}

/**
 * Calculate payment amount for Waffo Pancake payment
 */
export async function calculateWaffoPancakeAmount(
  request: AmountRequest
): Promise<AmountResponse> {
  const res = await api.post('/api/user/waffo-pancake/amount', request, {
    skipBusinessError: true,
  } as Record<string, unknown>)
  return res.data
}

/**
 * Request Waffo Pancake payment
 */
export async function requestWaffoPancakePayment(
  request: WaffoPancakePaymentRequest,
  signal?: AbortSignal
): Promise<WaffoPancakePaymentResponse> {
  const res = await postCheckoutRequest<WaffoPancakePaymentResponse>(
    '/api/user/waffo-pancake/pay',
    request,
    signal
  )
  return res.data
}

/**
 * Get affiliate code
 */
export async function getAffiliateCode(): Promise<AffiliateCodeResponse> {
  const res = await api.get('/api/user/aff')
  return res.data
}

/**
 * Transfer affiliate quota to balance
 */
export async function transferAffiliateQuota(
  request: AffiliateTransferRequest
): Promise<AffiliateTransferResponse> {
  const res = await api.post('/api/user/aff_transfer', request)
  return res.data
}

/**
 * Get billing history for current user
 */
export async function getUserBillingHistory(
  page: number,
  pageSize: number,
  keyword?: string,
  signal?: AbortSignal
): Promise<ApiResponse<BillingHistoryResponse>> {
  const params = new URLSearchParams({
    p: page.toString(),
    page_size: pageSize.toString(),
  })
  if (keyword) {
    params.append('keyword', keyword)
  }
  const url = `/api/user/topup/self?${params.toString()}`
  const res = signal
    ? await api.get(url, { signal, disableDuplicate: true })
    : await api.get(url)
  return res.data
}

/**
 * Get billing history for all users (admin only)
 */
export async function getAllBillingHistory(
  page: number,
  pageSize: number,
  keyword?: string,
  signal?: AbortSignal
): Promise<ApiResponse<BillingHistoryResponse>> {
  const params = new URLSearchParams({
    p: page.toString(),
    page_size: pageSize.toString(),
  })
  if (keyword) {
    params.append('keyword', keyword)
  }
  const url = `/api/user/topup?${params.toString()}`
  const res = signal
    ? await api.get(url, { signal, disableDuplicate: true })
    : await api.get(url)
  return res.data
}

/**
 * Complete a pending order (admin only)
 */
export async function completeOrder(
  request: CompleteOrderRequest
): Promise<ApiResponse> {
  const res = await api.post('/api/user/topup/complete', request)
  return res.data
}
