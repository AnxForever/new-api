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
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { AxiosAdapter } from 'axios'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { PAYMENT_TYPES } from '../constants'
import { useCreemPayment } from './use-creem-payment'
import { requestPaymentAmount, usePayment } from './use-payment'
import { useWaffoPancakePayment } from './use-waffo-pancake-payment'
import { useWaffoPayment } from './use-waffo-payment'

const previousAdapter = api.defaults.adapter

afterEach(() => {
  cleanup()
  api.defaults.adapter = previousAdapter
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  vi.restoreAllMocks()
})

test.each(['regular', 'stripe', 'creem', 'waffo', 'pancake'] as const)(
  'cancels %s checkout on unmount and never opens its late response',
  async (provider) => {
    useAuthStore.getState().auth.setBundle({
      access_token: 'test-payment-access',
      token_type: 'Bearer',
      access_expires_at: 9_999_999_999,
      user: { id: 1, username: 'wallet-reader', role: 1 },
      session: {
        sid: 'wallet-session',
        current: true,
        login_method: 'test',
        ip: '',
        user_agent: '',
        created_at: 1,
        last_active_at: 1,
        expires_at: 9_999_999_999,
      },
    })
    let signal: AbortSignal | undefined
    let complete: (() => void) | undefined
    api.defaults.adapter = ((config) => {
      signal = config.signal as AbortSignal
      return new Promise((resolve) => {
        complete = () =>
          resolve({
            status: 200,
            statusText: 'OK',
            headers: {},
            config,
            data: {
              message: 'success',
              url: 'https://payment.example.invalid/',
              data: {
                out_trade_no: 'own-order',
                pay_link: 'https://payment.example.invalid/',
                checkout_url: 'https://payment.example.invalid/',
                payment_url: 'https://payment.example.invalid/',
              },
            },
          })
      })
    }) as AxiosAdapter
    const beforeOpen = vi.fn(() => true)
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    const submit = vi
      .spyOn(HTMLFormElement.prototype, 'submit')
      .mockImplementation(() => undefined)
    const view = renderHook(() => ({
      regular: usePayment(beforeOpen),
      creem: useCreemPayment(beforeOpen),
      waffo: useWaffoPayment(beforeOpen),
      pancake: useWaffoPancakePayment(beforeOpen),
    }))
    let pending!: Promise<boolean>
    act(() => {
      if (provider === 'regular' || provider === 'stripe') {
        pending = view.result.current.regular.processPayment(
          10,
          provider === 'stripe' ? 'stripe' : 'alipay'
        )
      } else if (provider === 'creem') {
        pending = view.result.current.creem.processCreemPayment('test-product')
      } else if (provider === 'waffo') {
        pending = view.result.current.waffo.processWaffoPayment(10, 0)
      } else {
        pending = view.result.current.pancake.processWaffoPancakePayment(10)
      }
    })
    await waitFor(() => expect(complete).toBeDefined())
    view.unmount()
    expect(signal?.aborted).toBe(true)
    await act(async () => {
      complete?.()
      expect(await pending).toBe(false)
    })
    expect(beforeOpen).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()
  }
)

describe('payment amount routing', () => {
  test('uses the dedicated Waffo amount calculator', async () => {
    const calls: string[] = []
    const amount = await requestPaymentAmount(120, PAYMENT_TYPES.WAFFO, {
      regular: async () => {
        calls.push('regular')
        return { success: true, data: '1' }
      },
      stripe: async () => {
        calls.push('stripe')
        return { success: true, data: '2' }
      },
      waffo: async (request) => {
        calls.push(`waffo:${request.amount}`)
        return { success: true, data: '18.75' }
      },
      waffoPancake: async () => {
        calls.push('pancake')
        return { success: true, data: '4' }
      },
    })

    expect(amount).toBe(18.75)
    expect(calls).toEqual(['waffo:120'])
  })
})

test('records only the order reference before opening a checkout', async () => {
  useAuthStore.getState().auth.setBundle({
    access_token: 'checkout-fixture',
    token_type: 'Bearer',
    access_expires_at: 9_999_999_999,
    user: { id: 1, username: 'wallet-reader', role: 1 },
    session: {
      sid: 'wallet-session',
      current: true,
      login_method: 'test',
      ip: '',
      user_agent: '',
      created_at: 1,
      last_active_at: 1,
      expires_at: 9_999_999_999,
    },
  })
  api.defaults.adapter = (async (config) => ({
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
    data: {
      message: 'success',
      url: 'https://payment.example.invalid/checkout?token=fixture-secret',
      data: { out_trade_no: 'own-order-1', sign: 'fixture-signature' },
    },
  })) as AxiosAdapter
  const steps: string[] = []
  const beforeOpen = vi.fn(() => {
    steps.push('remember')
    return true
  })
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {
    steps.push('open')
  })
  const { result } = renderHook(() => usePayment(beforeOpen))

  let opened = false
  await act(async () => {
    opened = await result.current.processPayment(10, 'alipay')
  })

  expect(opened).toBe(true)
  expect(beforeOpen).toHaveBeenCalledWith({ tradeNo: 'own-order-1' })
  expect(steps).toEqual(['remember', 'open'])
})
