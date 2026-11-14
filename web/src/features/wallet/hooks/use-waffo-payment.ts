import { isCancel } from 'axios'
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
import i18next from 'i18next'
import { useState, useCallback } from 'react'
import { toast } from 'sonner'

import { handleServerError } from '@/lib/handle-server-error'

import { requestWaffoPayment, isApiSuccess } from '../api'
import { getPaymentErrorTranslation } from '../lib'
import type { BeforeCheckoutOpen } from '../types'
import { useCheckoutLifecycle } from './use-checkout-lifecycle'

function getPaymentUrl(data: unknown): string | null {
  if (!data || typeof data !== 'object') {
    return null
  }

  if ('payment_url' in data && typeof data.payment_url === 'string') {
    return data.payment_url
  }

  return null
}

function getErrorMessage(message: string | undefined, data: unknown): string {
  if (typeof data === 'string' && data.trim()) {
    return data
  }

  return (
    (message && message !== 'success' ? message : undefined) ||
    i18next.t('Payment request failed')
  )
}

/**
 * Hook for handling Waffo payment processing
 */
export function useWaffoPayment(beforeOpen?: BeforeCheckoutOpen) {
  const [processing, setProcessing] = useState(false)
  const beginCheckout = useCheckoutLifecycle(beforeOpen)

  const processWaffoPayment = useCallback(
    async (topupAmount: number, payMethodIndex?: number) => {
      const operation = beginCheckout()
      if (!operation) return false
      setProcessing(true)

      try {
        const response = await requestWaffoPayment(
          {
            amount: Math.floor(topupAmount),
            pay_method_index: payMethodIndex,
          },
          operation.signal
        )

        if (!operation.isCurrent()) return false

        if (isApiSuccess(response)) {
          const paymentUrl = getPaymentUrl(response.data)

          if (paymentUrl) {
            if (!(await operation.approve({ tradeNo: null }))) return false
            window.open(paymentUrl, '_blank')
            toast.success(i18next.t('Redirecting to payment page...'))
            return true
          }
        }

        handleServerError(response, undefined, {
          title:
            getPaymentErrorTranslation(response) ??
            getErrorMessage(response.message, response.data),
        })
        return false
      } catch (error) {
        if (!isCancel(error)) {
          handleServerError(error, i18next.t('Payment request failed'))
        }
        return false
      } finally {
        operation.finish()
        setProcessing(false)
      }
    },
    [beginCheckout]
  )

  return { processing, processWaffoPayment }
}
