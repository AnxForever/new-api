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
import { CancelledError, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import {
  AxiosError,
  AxiosHeaders,
  CanceledError,
  type AxiosAdapter,
} from 'axios'
import { createElement, type ReactNode } from 'react'
import { toast } from 'sonner'
import { afterEach, expect, it, vi } from 'vitest'

import { saveModelPricing } from '@/features/model-pricing/api'
import { useUpdateOption } from '@/features/system-settings/hooks/use-update-option'
import {
  getAllBillingHistory,
  getUserBillingHistory,
  requestCreemPayment,
  requestPayment,
  requestStripePayment,
  requestWaffoPancakePayment,
  requestWaffoPayment,
} from '@/features/wallet/api'
import { applyAuthBundle, getSelf } from '@/lib/api'
import { handleServerError } from '@/lib/handle-server-error'
import { api } from '@/lib/http-client'
import { createAppQueryClient } from '@/lib/query-client'
import { AuthOperationError } from '@/lib/secure-verification'
import {
  createServerError,
  getServerErrorMessage,
} from '@/lib/server-error-message'
import { useAuthStore, type AuthBundle } from '@/stores/auth-store'

const originalAdapter = api.defaults.adapter

function checkoutAuthBundle(userId = 1, sid = 'checkout-session'): AuthBundle {
  return {
    access_token: 'checkout-access',
    token_type: 'Bearer',
    access_expires_at: 9_999_999_999,
    user: { id: userId, username: `checkout-user-${userId}`, role: 1 },
    session: {
      sid,
      current: true,
      login_method: 'test',
      ip: '',
      user_agent: '',
      created_at: 1,
      last_active_at: 1,
      expires_at: 9_999_999_999,
    },
  }
}

afterEach(() => {
  api.defaults.adapter = originalAdapter
  vi.restoreAllMocks()
  useAuthStore.getState().auth.reset()
  window.history.replaceState({}, '', '/')
})

it('reports the pricing rejection once when the request error reaches multiple handlers', async () => {
  const message = 'model_pricing: unknown name fixed (1:16)'
  const notify = vi.spyOn(toast, 'error').mockReturnValue('pricing-error')
  const adapter: AxiosAdapter = async (config) => {
    throw new AxiosError(
      'Request failed with status code 400',
      'ERR_BAD_REQUEST',
      config,
      undefined,
      {
        data: { success: false, message },
        status: 400,
        statusText: 'Bad Request',
        headers: {},
        config,
      }
    )
  }
  api.defaults.adapter = adapter
  await saveModelPricing([
    { model_name: 'example', expected_version: 'v1', pricing: {}, reset: true },
  ]).catch((error) => {
    handleServerError(error)
    handleServerError(error)
  })
  expect(notify.mock.calls.map(([message]) => message)).toEqual([message])
})

it('uses an ordinary Error message and reports identical independent failures separately', () => {
  const notify = vi.spyOn(toast, 'error').mockReturnValue('error')
  handleServerError(new Error('The expression is invalid'))
  handleServerError(new Error('The expression is invalid'))
  expect(notify.mock.calls.map(([message]) => message)).toEqual([
    'The expression is invalid',
    'The expression is invalid',
  ])
})

it('keeps unsuccessful business responses resolved and silent until a caller handles them', async () => {
  const notify = vi.spyOn(toast, 'error').mockReturnValue('error')
  const payload = { success: false, message: 'Invalid expression' }
  api.defaults.adapter = async (config) => ({
    data: payload,
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  })
  const response = await api.patch('/api/option/model_pricing', {})
  expect(response.data).toEqual(payload)
  expect(notify).not.toHaveBeenCalled()
  handleServerError(response.data)
  handleServerError(createServerError(response.data))
  expect(notify.mock.calls.map(([message]) => message)).toEqual([
    'Invalid expression',
  ])
})

it('uses production mutation callbacks to report nested pricing failures only once per operation', async () => {
  const client = createAppQueryClient()
  const notify = vi.spyOn(toast, 'error').mockReturnValue('error')
  api.defaults.adapter = async (config) => ({
    data: { success: false, message: 'Invalid expression' },
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  })
  for (const name of ['first attempt', 'second attempt']) {
    const inner = client
      .getMutationCache()
      .build(client, { mutationFn: saveModelPricing })
    const outer = client.getMutationCache().build(client, {
      mutationFn: () =>
        inner.execute([
          {
            model_name: name,
            expected_version: 'v1',
            pricing: {},
            reset: true,
          },
        ]),
      onError: (error) => handleServerError(error),
    })
    await outer.execute(undefined).catch((error) => handleServerError(error))
  }
  expect(notify.mock.calls.map(([message]) => message)).toEqual([
    'Invalid expression',
    'Invalid expression',
  ])
  client.clear()
})

it('only reports a query failure after retries are exhausted and stays silent when a retry succeeds', async () => {
  const client = createAppQueryClient()
  const notify = vi.spyOn(toast, 'error').mockReturnValue('error')
  let attempts = 0
  api.defaults.adapter = async (config) => {
    attempts++
    if (attempts <= 2) throw new AxiosError('Offline', 'ERR_NETWORK', config)
    return {
      data: { success: true },
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    }
  }
  await client.fetchQuery({
    queryKey: ['retry success'],
    queryFn: () => api.get('/retry-success'),
    retry: 2,
    retryDelay: 0,
  })
  expect(attempts).toBe(3)
  expect(notify).not.toHaveBeenCalled()
  api.defaults.adapter = async (config) => {
    throw new AxiosError('Offline', 'ERR_NETWORK', config)
  }
  await client
    .fetchQuery({
      queryKey: ['retry failure'],
      queryFn: () => api.get('/retry-failure'),
      retry: 2,
      retryDelay: 0,
    })
    .catch(handleServerError)
  expect(notify.mock.calls.map(([message]) => message)).toEqual(['Offline'])
  client.clear()
})

it('lets a local handler own notifications when automatic error toasts are disabled', async () => {
  const client = createAppQueryClient()
  const notify = vi.spyOn(toast, 'error').mockReturnValue('error')
  const failure = new Error('Inline error')
  const mutation = client.getMutationCache().build(client, {
    mutationFn: async () => {
      throw failure
    },
    meta: { errorToast: false },
  })
  await expect(mutation.execute(undefined)).rejects.toBe(failure)
  expect(notify).not.toHaveBeenCalled()
  handleServerError(failure)
  expect(notify.mock.calls.map(([message]) => message)).toEqual([
    'Inline error',
  ])
  const queryError = new Error('Silent query')
  await expect(
    client.fetchQuery({
      queryKey: ['silent'],
      queryFn: async () => {
        throw queryError
      },
      retry: false,
      meta: { errorToast: false },
    })
  ).rejects.toBe(queryError)
  expect(notify).toHaveBeenCalledTimes(1)
  client.clear()
})

it('keeps cancellations silent even after wrapping them in another error', () => {
  const notify = vi.spyOn(toast, 'error').mockReturnValue('error')
  for (const error of [
    new CanceledError(),
    new DOMException('Aborted', 'AbortError'),
    new CancelledError(),
  ]) {
    handleServerError(new Error('Request failed', { cause: error }))
  }
  expect(notify).not.toHaveBeenCalled()
})

it.each([
  [
    { response: { data: { message: 'Backend detail' } }, message: 'HTTP 400' },
    'Backend detail',
  ],
  [
    { response: { data: { error: { message: 'Nested detail' } } } },
    'Nested detail',
  ],
  [{ error: 'String error' }, 'String error'],
  [{ title: 'Response title' }, 'Response title'],
  [{ response: { status: 304, data: {} } }, 'Content not modified!'],
  [{ message: ' ' }, 'Operation failed'],
  [null, 'Operation failed'],
  [{ response: { data: '<html>proxy error</html>' } }, 'Operation failed'],
])('extracts a useful message or fallback from %j', (error, expected) => {
  expect(getServerErrorMessage(error, 'Operation failed')).toBe(expected)
})

it('preserves safe authentication messages and recognizes their original failure without exposing its payload', () => {
  const notify = vi.spyOn(toast, 'error').mockReturnValue('error')
  const original = new AxiosError(
    'HTTP 500',
    'ERR_BAD_RESPONSE',
    undefined,
    undefined,
    {
      data: { message: 'private server detail' },
      status: 500,
      statusText: 'Error',
      headers: {},
      config: { headers: new AxiosHeaders() },
    }
  )
  const safe = AuthOperationError.from(original)
  const wrapper = new Error('Operation failed', { cause: safe })
  expect(getServerErrorMessage(wrapper)).toBe('Please try again later.')
  handleServerError(wrapper)
  handleServerError(original)
  expect(notify.mock.calls.map(([message]) => message)).toEqual([
    'Please try again later.',
  ])
})

it('handles circular error causes and prioritizes translated stable error codes', () => {
  const error = new Error('Raw error')
  error.cause = { code: 'AUTH_INTERNAL_ERROR', cause: error }
  expect(getServerErrorMessage(error)).toBe('Please try again later.')
  const notify = vi.spyOn(toast, 'error').mockReturnValue('error')
  handleServerError(error)
  handleServerError(error.cause)
  expect(notify).toHaveBeenCalledTimes(1)
})

it.each([200, 401])(
  'refreshes a 401 through the real auth client and only reports a terminal failure (refresh HTTP %i)',
  async (refreshStatus) => {
    window.history.replaceState({}, '', '/sign-in')
    const original: AuthBundle = {
      access_token: 'expired-access',
      token_type: 'Bearer',
      access_expires_at: 1,
      user: { id: 1, username: 'test-user', role: 1 },
      session: {
        sid: 'test-session',
        current: true,
        login_method: 'password',
        ip: '',
        user_agent: '',
        created_at: 1,
        last_active_at: 1,
        expires_at: 2_000_000_000,
      },
    }
    useAuthStore.getState().auth.setBundle(original)
    const fresh = {
      ...original,
      access_token: 'fresh-access',
      access_expires_at: 2_000_000_000,
    }
    const open = vi.spyOn(XMLHttpRequest.prototype, 'open')
    vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(function (
      this: XMLHttpRequest
    ) {
      Object.defineProperties(this, {
        status: { value: refreshStatus, configurable: true },
        statusText: { value: 'Refresh response', configurable: true },
        responseText: {
          value: JSON.stringify({
            success: refreshStatus === 200,
            data: fresh,
          }),
          configurable: true,
        },
        readyState: { value: 4, configurable: true },
      })
      this.onloadend?.(new ProgressEvent('loadend'))
    })
    let requests = 0
    api.defaults.adapter = async (config) => {
      requests++
      if (!config.authRetry) {
        throw new AxiosError('HTTP 401', 'ERR_BAD_REQUEST', config, undefined, {
          data: { message: 'Access token expired' },
          status: 401,
          statusText: 'Unauthorized',
          headers: {},
          config,
        })
      }
      expect(config.headers.get('Authorization')).toBe('Bearer fresh-access')
      return {
        data: { success: true },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      }
    }
    const notify = vi.spyOn(toast, 'error').mockReturnValue('error')
    const client = createAppQueryClient()
    await client
      .fetchQuery({
        queryKey: ['refresh', refreshStatus],
        queryFn: () => api.get('/protected'),
        retry: false,
      })
      .catch(handleServerError)
    expect(open).toHaveBeenCalledTimes(1)
    expect(open.mock.calls[0][1]).toBe('/api/user/auth/refresh')
    if (refreshStatus === 200) {
      expect(requests).toBe(2)
      expect(notify).not.toHaveBeenCalled()
      expect(useAuthStore.getState().auth.accessToken).toBe('fresh-access')
    } else {
      expect(requests).toBe(1)
      expect(notify.mock.calls.map(([message]) => message)).toEqual([
        'Session expired!',
      ])
      expect(useAuthStore.getState().auth.accessToken).toBeNull()
    }
    client.clear()
  }
)

it('never refreshes or replays a failed single-use authorization request', async () => {
  useAuthStore.getState().auth.setBundle({
    access_token: 'access',
    token_type: 'Bearer',
    access_expires_at: 2_000_000_000,
    user: { id: 1, username: 'test-user', role: 1 },
    session: {
      sid: 'proof-session',
      current: true,
      login_method: 'password',
      ip: '',
      user_agent: '',
      created_at: 1,
      last_active_at: 1,
      expires_at: 2_000_000_000,
    },
  })
  const send = vi.spyOn(XMLHttpRequest.prototype, 'send')
  const adapter = vi.fn<AxiosAdapter>(async (config) => {
    throw new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, undefined, {
      data: { message: 'Proof rejected' },
      status: 401,
      statusText: 'Unauthorized',
      headers: {},
      config,
    })
  })
  api.defaults.adapter = adapter
  const notify = vi.spyOn(toast, 'error').mockReturnValue('error')
  await api
    .post(
      '/sensitive',
      {},
      {
        singleUseAuthorization: true,
        skipErrorHandler: true,
        headers: { 'X-Security-Proof': 'test-proof' },
      }
    )
    .catch(handleServerError)
  expect(adapter).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
  expect(notify.mock.calls.map(([message]) => message)).toEqual([
    'Proof rejected',
  ])
})

it.each([
  [
    'Epay',
    '/api/user/pay',
    (signal?: AbortSignal) =>
      requestPayment({ amount: 10, payment_method: 'alipay' }, signal),
  ],
  [
    'Stripe',
    '/api/user/stripe/pay',
    (signal?: AbortSignal) =>
      requestStripePayment({ amount: 10, payment_method: 'stripe' }, signal),
  ],
  [
    'Creem',
    '/api/user/creem/pay',
    (signal?: AbortSignal) =>
      requestCreemPayment(
        { product_id: 'product-fixture', payment_method: 'creem' },
        signal
      ),
  ],
  [
    'Waffo',
    '/api/user/waffo/pay',
    (signal?: AbortSignal) => requestWaffoPayment({ amount: 10 }, signal),
  ],
  [
    'Waffo Pancake',
    '/api/user/waffo-pancake/pay',
    (signal?: AbortSignal) =>
      requestWaffoPancakePayment({ amount: 10 }, signal),
  ],
] as const)(
  'does not refresh or replay a rejected %s checkout',
  async (_name, path, createCheckout) => {
    useAuthStore.getState().auth.setBundle(checkoutAuthBundle())
    vi.spyOn(toast, 'error').mockReturnValue('checkout-error')
    const refreshSend = vi.spyOn(XMLHttpRequest.prototype, 'send')
    const adapter = vi.fn<AxiosAdapter>(async (config) => {
      expect(config.url).toBe(path)
      expect(config.singleUseAuthorization).toBe(true)
      expect(config.skipBusinessError).toBe(true)
      expect(config.skipAuthRefresh).toBe(true)
      throw new AxiosError(
        'Unauthorized',
        'ERR_BAD_REQUEST',
        config,
        undefined,
        {
          data: { message: 'Session expired!' },
          status: 401,
          statusText: 'Unauthorized',
          headers: {},
          config,
        }
      )
    })
    api.defaults.adapter = adapter
    await expect(createCheckout()).rejects.toBeInstanceOf(AxiosError)
    expect(adapter).toHaveBeenCalledTimes(1)
    expect(refreshSend).not.toHaveBeenCalled()
  }
)

it('does not refresh credentials or dispatch an already abandoned checkout', async () => {
  useAuthStore
    .getState()
    .auth.setBundle({ ...checkoutAuthBundle(), access_expires_at: 1 })
  const refreshSend = vi
    .spyOn(XMLHttpRequest.prototype, 'send')
    .mockImplementation(() => {
      throw new Error('An abandoned checkout must not refresh credentials')
    })
  const adapter = vi.fn<AxiosAdapter>()
  api.defaults.adapter = adapter
  const controller = new AbortController()
  controller.abort()
  await expect(
    requestPayment({ amount: 10, payment_method: 'alipay' }, controller.signal)
  ).rejects.toMatchObject({ code: 'ERR_CANCELED' })
  expect(refreshSend).not.toHaveBeenCalled()
  expect(adapter).not.toHaveBeenCalled()
})

it('does not dispatch an old checkout under a new account while authorization is refreshing', async () => {
  const original = { ...checkoutAuthBundle(), access_expires_at: 1 }
  useAuthStore.getState().auth.setBundle(original)
  const pendingRefresh: { complete?: () => void } = {}
  vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(function (
    this: XMLHttpRequest
  ) {
    pendingRefresh.complete = () => {
      Object.defineProperties(this, {
        status: { value: 200, configurable: true },
        statusText: { value: 'Refresh response', configurable: true },
        responseText: {
          value: JSON.stringify({
            success: true,
            data: { ...original, access_expires_at: 9_999_999_999 },
          }),
          configurable: true,
        },
        readyState: { value: 4, configurable: true },
      })
      this.onloadend?.(new ProgressEvent('loadend'))
    }
  })
  const adapter = vi.fn<AxiosAdapter>(async (config) => ({
    data: { message: 'success' },
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  }))
  api.defaults.adapter = adapter
  const checkout = requestPayment({
    amount: 10,
    payment_method: 'alipay',
  }).catch((error: unknown) => error)
  await vi.waitFor(() => expect(pendingRefresh.complete).toBeDefined())
  applyAuthBundle(checkoutAuthBundle(2, 'new-account-session'), false)
  const completeRefresh = pendingRefresh.complete
  if (!completeRefresh) throw new Error('The refresh request did not start')
  completeRefresh()
  expect(await checkout).toMatchObject({ code: 'ERR_CANCELED' })
  expect(adapter).not.toHaveBeenCalled()
  expect(useAuthStore.getState().auth.user?.id).toBe(2)
})

it.each([
  ['account', (signal: AbortSignal) => getSelf(signal)],
  [
    'own billing history',
    (signal: AbortSignal) => getUserBillingHistory(1, 20, undefined, signal),
  ],
  [
    'operator billing history',
    (signal: AbortSignal) => getAllBillingHistory(1, 20, undefined, signal),
  ],
] as const)(
  'starts a fresh %s read when a cancelled request with the same URL is still settling',
  async (_name, read) => {
    useAuthStore.getState().auth.setBundle(checkoutAuthBundle())
    let releaseFirst = () => {}
    let calls = 0
    const adapter = vi.fn<AxiosAdapter>((config) => {
      calls++
      return new Promise((resolve) => {
        const response = {
          data: { success: true, data: [] },
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        }
        if (calls === 1) releaseFirst = () => resolve(response)
        else resolve(response)
      })
    })
    api.defaults.adapter = adapter
    const abandoned = new AbortController()
    const first = read(abandoned.signal).catch((error: unknown) => error)
    await vi.waitFor(() => expect(adapter).toHaveBeenCalledTimes(1))
    abandoned.abort()
    const second = read(new AbortController().signal).catch(
      (error: unknown) => error
    )
    try {
      await vi.waitFor(() => expect(adapter).toHaveBeenCalledTimes(2))
      expect(await second).toEqual({ success: true, data: [] })
    } finally {
      releaseFirst()
      expect(await first).toMatchObject({ code: 'ERR_CANCELED' })
      await second
    }
  }
)

it('rejects an unsuccessful setting update so callers cannot proceed as if it saved, with one useful notification', async () => {
  const client = createAppQueryClient()
  const notify = vi.spyOn(toast, 'error').mockReturnValue('setting-error')
  const success = vi.spyOn(toast, 'success').mockReturnValue('saved')
  api.defaults.adapter = async (config) => ({
    data: { success: false, message: 'Setting value is invalid' },
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  })
  const { result, unmount } = renderHook(() => useUpdateOption(), {
    wrapper: (props: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, props.children),
  })
  await act(async () => {
    await expect(
      result.current.mutateAsync({ key: 'QuotaPerUnit', value: 'invalid' })
    ).rejects.toThrow('Setting value is invalid')
  })
  expect(notify.mock.calls.map(([message]) => message)).toEqual([
    'Setting value is invalid',
  ])
  expect(success).not.toHaveBeenCalled()
  unmount()
  client.clear()
})
