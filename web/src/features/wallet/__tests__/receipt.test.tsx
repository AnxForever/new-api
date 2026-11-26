import { webcrypto } from 'node:crypto'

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
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AxiosError,
  CanceledError,
  type AxiosAdapter,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios'
import { createInstance } from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import en from '@/i18n/locales/en.json'
import zh from '@/i18n/locales/zh.json'
import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { TopupConfirmationCard } from '../components/topup-confirmation-card'
import { usePayment } from '../hooks/use-payment'
import { useWalletReceipt } from '../hooks/use-wallet-receipt'
import { Wallet } from '../index'
import {
  loadCheckoutMarker,
  saveCheckoutMarker,
  walletReceiptStorageKey,
} from '../lib/checkout-receipt'
import type { TopupRecord } from '../types'

const originalAdapter = api.defaults.adapter
const originalVisibility = Object.getOwnPropertyDescriptor(
  document,
  'visibilityState'
)
const originalSubtle = Object.getOwnPropertyDescriptor(crypto, 'subtle')
const clients: QueryClient[] = []

function signIn(id = 1, role = 1, sid = `receipt-session-${id}`) {
  useAuthStore.getState().auth.setBundle({
    access_token: `test-receipt-access-${id}`,
    token_type: 'Bearer',
    access_expires_at: 9_999_999_999,
    user: { id, username: `wallet-${id}`, role },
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
  })
}

function self(id = 1, quota = 100) {
  return {
    id,
    username: `wallet-${id}`,
    quota,
    used_quota: 0,
    request_count: 0,
    aff_quota: 0,
    aff_history_quota: 0,
    aff_count: 0,
    group: 'default',
  }
}

function order(overrides: Partial<TopupRecord> = {}): TopupRecord {
  return {
    id: 1,
    user_id: 1,
    amount: 10,
    money: 10,
    trade_no: 'order-1',
    payment_method: 'alipay',
    create_time: 1_700_000_000,
    status: 'pending',
    ...overrides,
  }
}

function response(config: InternalAxiosRequestConfig, data: unknown) {
  return {
    data: { success: true, data },
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  }
}

function ReceiptHost() {
  const receipt = useWalletReceipt()
  return (
    <TopupConfirmationCard receipt={receipt} onOpenHistory={() => undefined} />
  )
}

async function seed(
  tradeNo: string | null,
  id = 1,
  sid = `receipt-session-${id}`
) {
  const key = await walletReceiptStorageKey({ userId: id, sessionId: sid })
  expect(key).not.toBeNull()
  if (!key) throw new Error('Web Crypto unavailable in receipt test')
  saveCheckoutMarker(key, { tradeNo, startedAt: Date.now() })
  return key
}

beforeEach(() => {
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  signIn()
  window.sessionStorage.clear()
  window.localStorage.clear()
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  })
  Object.defineProperty(crypto, 'subtle', {
    configurable: true,
    value: webcrypto.subtle,
  })
})

afterEach(async () => {
  cleanup()
  for (const client of clients.splice(0)) {
    await client.cancelQueries()
    client.clear()
  }
  api.defaults.adapter = originalAdapter
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  if (originalVisibility) {
    Object.defineProperty(document, 'visibilityState', originalVisibility)
  } else Reflect.deleteProperty(document, 'visibilityState')
  if (originalSubtle) Object.defineProperty(crypto, 'subtle', originalSubtle)
  else Reflect.deleteProperty(crypto, 'subtle')
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('top-up confirmation', () => {
  it('keeps failed recent records without poisoning other owned results', async () => {
    api.defaults.adapter = (async (config) =>
      response(
        config,
        config.url === '/api/user/self'
          ? self()
          : {
              items: [
                order({ status: 'failed' }),
                order({ id: 2, trade_no: 'order-2', status: 'success' }),
              ],
              total: 2,
            }
      )) as AxiosAdapter
    const { result } = renderHook(() => useWalletReceipt())
    await waitFor(() => expect(result.current.user?.id).toBe(1))

    expect(result.current.error).toBe(false)
    expect(result.current.records.map((record) => record.status)).toEqual([
      'failed',
      'success',
    ])
  })

  it('shows an exact failed order as terminal without success or pending polling', async () => {
    const key = await seed('order-1')
    let reads = 0
    api.defaults.adapter = (async (config) => {
      reads++
      return response(
        config,
        config.url === '/api/user/self'
          ? self()
          : { items: [order({ status: 'failed' })], total: 1 }
      )
    }) as AxiosAdapter
    render(<ReceiptHost />)

    expect(await screen.findByText('Failed')).toBeVisible()
    expect(
      screen.getByText(
        'This order is marked failed. If you already paid, contact support with the order number.'
      )
    ).toBeVisible()
    expect(
      screen.queryByText('Awaiting credit confirmation')
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText('This top-up has been credited to your account.')
    ).not.toBeInTheDocument()
    expect(window.sessionStorage.getItem(key)).toBeNull()
    const stoppedReads = reads
    vi.useFakeTimers()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(reads).toBe(stoppedReads)
  })

  it('translates confirmation status and the read-only check action when the language changes', async () => {
    const i18n = createInstance()
    await i18n.use(initReactI18next).init({
      lng: 'zh',
      fallbackLng: false,
      nsSeparator: false,
      resources: { en, zh },
      interpolation: { escapeValue: false },
    })
    await seed('order-1')
    api.defaults.adapter = (async (config) =>
      response(
        config,
        config.url === '/api/user/self'
          ? self()
          : { items: [order()], total: 1 }
      )) as AxiosAdapter
    render(
      <I18nextProvider i18n={i18n}>
        <ReceiptHost />
      </I18nextProvider>
    )
    expect(await screen.findByText('待确认到账')).toBeVisible()
    expect(
      screen.getByRole('button', { name: '我已支付，查询到账' })
    ).toBeVisible()

    await act(async () => {
      await i18n.changeLanguage('en')
    })
    expect(screen.getByText('Awaiting credit confirmation')).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'I have paid, check credit' })
    ).toBeVisible()
  })

  it('confirms only the exact referenced order and checks it without creating another checkout', async () => {
    const user = userEvent.setup()
    const key = await seed('order-1')
    let paid = false
    const requests: string[] = []
    api.defaults.adapter = (async (config) => {
      requests.push(`${config.method} ${config.url}`)
      return response(
        config,
        config.url === '/api/user/self'
          ? self()
          : {
              items: [order({ status: paid ? 'success' : 'pending' })],
              total: 1,
            }
      )
    }) as AxiosAdapter
    render(<ReceiptHost />)
    expect(
      await screen.findByText('Awaiting credit confirmation')
    ).toBeVisible()
    expect(
      screen.queryByText('This top-up has been credited to your account.')
    ).not.toBeInTheDocument()

    paid = true
    await user.click(
      screen.getByRole('button', { name: 'I have paid, check credit' })
    )
    expect(
      await screen.findByText('This top-up has been credited to your account.')
    ).toBeVisible()
    expect(window.sessionStorage.getItem(key)).toBeNull()
    expect(requests.every((request) => request.startsWith('get '))).toBe(true)
    expect(
      requests.some(
        (request) =>
          request.includes('topup/self?') && request.includes('keyword=order-1')
      )
    ).toBe(true)
  })

  it('does not mistake a fuzzy search result or a higher balance for crediting this order', async () => {
    await seed('order-1')
    let quota = 100
    api.defaults.adapter = (async (config) =>
      response(
        config,
        config.url === '/api/user/self'
          ? self(1, quota)
          : {
              items: [order({ trade_no: 'order-10', status: 'success' })],
              total: 1,
            }
      )) as AxiosAdapter
    const { result } = renderHook(() => useWalletReceipt())
    await waitFor(() => expect(result.current.user?.quota).toBe(100))

    quota = 300
    await act(async () => {
      await result.current.refresh(true)
    })
    expect(result.current.user?.quota).toBe(300)
    expect(result.current.matchedOrder).toBeUndefined()
    expect(result.current.pending).toBe(true)
  })

  it('shows only recent records when no exact checkout reference is known', async () => {
    await seed(null)
    api.defaults.adapter = (async (config) =>
      response(
        config,
        config.url === '/api/user/self'
          ? self()
          : {
              items: [order({ trade_no: 'older-success', status: 'success' })],
              total: 1,
            }
      )) as AxiosAdapter
    render(<ReceiptHost />)

    expect(await screen.findByText('older-success')).toBeVisible()
    expect(screen.getByText(/Without an exact order reference/)).toBeVisible()
    expect(
      screen.queryByText('This top-up has been credited to your account.')
    ).not.toBeInTheDocument()
  })

  it('shows an expired referenced order without declaring that the user did not pay', async () => {
    await seed('order-1')
    api.defaults.adapter = (async (config) =>
      response(
        config,
        config.url === '/api/user/self'
          ? self()
          : { items: [order({ status: 'expired' })], total: 1 }
      )) as AxiosAdapter
    render(<ReceiptHost />)

    expect(await screen.findByText('Expired')).toBeVisible()
    expect(
      screen.getByText(
        'This order has expired. If you already paid, contact support with the order number.'
      )
    ).toBeVisible()
  })

  it('keeps the last balance and order result when a return check fails', async () => {
    const user = userEvent.setup()
    await seed('order-1')
    let fail = false
    api.defaults.adapter = (async (config) => {
      if (fail) {
        throw new AxiosError('network unavailable', 'ERR_NETWORK', config)
      }
      return response(
        config,
        config.url === '/api/user/self'
          ? self()
          : { items: [order()], total: 1 }
      )
    }) as AxiosAdapter
    render(<ReceiptHost />)
    expect(
      await screen.findByText('Awaiting credit confirmation')
    ).toBeVisible()

    fail = true
    await user.click(
      screen.getByRole('button', { name: 'I have paid, check credit' })
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The last available balance and records are shown.'
    )
    expect(screen.getByText('Awaiting credit confirmation')).toBeVisible()
  })

  it('times out a non-settling read and ignores its eventual late result', async () => {
    await seed('order-1')
    let hold = false
    const late: Array<() => void> = []
    api.defaults.adapter = ((config) => {
      const data =
        config.url === '/api/user/self'
          ? self(1, hold ? 999 : 100)
          : {
              items: [order({ status: hold ? 'success' : 'pending' })],
              total: 1,
            }
      if (hold) {
        return new Promise<AxiosResponse>((resolve) => {
          late.push(() => resolve(response(config, data)))
        })
      }
      return Promise.resolve(response(config, data))
    }) as AxiosAdapter
    const { result } = renderHook(() => useWalletReceipt())
    await waitFor(() => expect(result.current.user?.quota).toBe(100))
    act(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    vi.useFakeTimers()
    hold = true
    act(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'visible',
      })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(late).toHaveLength(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_001)
    })
    expect(result.current.refreshing).toBe(false)
    expect(result.current.error).toBe(true)
    expect(result.current.user?.quota).toBe(100)
    expect(result.current.matchedOrder?.status).toBe('pending')

    await act(async () => {
      for (const complete of late) complete()
      await Promise.resolve()
    })
    expect(result.current.user?.quota).toBe(100)
    expect(result.current.matchedOrder?.status).toBe('pending')
  })

  it('refreshes on return, pauses while hidden, and bounds automatic pending checks', async () => {
    await seed('order-1')
    let reads = 0
    api.defaults.adapter = (async (config) => {
      reads++
      return response(
        config,
        config.url === '/api/user/self'
          ? self()
          : { items: [order()], total: 1 }
      )
    }) as AxiosAdapter
    const { result, unmount } = renderHook(() => useWalletReceipt())
    await waitFor(() => expect(result.current.checkedAt).toBeGreaterThan(0))
    act(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    vi.useFakeTimers()
    const hiddenReads = reads
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(reads).toBe(hiddenReads)

    act(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'visible',
      })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(reads).toBeGreaterThan(hiddenReads)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_001)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(result.current.autoChecking).toBe(false)
    const stoppedReads = reads
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(reads).toBe(stoppedReads)
    unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(reads).toBe(stoppedReads)
  })

  it('aborts pending reads and drops cached owner data on account change', async () => {
    await seed('order-1')
    let hold = false
    const signals: AbortSignal[] = []
    api.defaults.adapter = ((config) => {
      const id =
        config.headers.get('Authorization') === 'Bearer test-receipt-access-2'
          ? 2
          : 1
      if (hold && id === 1) {
        const signal = config.signal as AbortSignal
        signals.push(signal)
        return new Promise<AxiosResponse>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new CanceledError()), {
            once: true,
          })
        )
      }
      return Promise.resolve(
        response(
          config,
          config.url === '/api/user/self'
            ? self(id)
            : {
                items: [order({ user_id: id, trade_no: `order-${id}` })],
                total: 1,
              }
        )
      )
    }) as AxiosAdapter
    const { result } = renderHook(() => useWalletReceipt())
    await waitFor(() => expect(result.current.user?.id).toBe(1))
    hold = true
    act(() => {
      void result.current.refresh(true)
    })
    await waitFor(() => expect(signals).toHaveLength(2))
    act(() => signIn(2))
    expect(signals.every((signal) => signal.aborted)).toBe(true)
    expect(result.current.user).toBeNull()
    await waitFor(() => expect(result.current.user?.id).toBe(2))
    expect(result.current.marker).toBeNull()
    expect(result.current.records.every((record) => record.user_id === 2)).toBe(
      true
    )
  })

  it('stores only an expiring order reference before submitting the signed payment form', async () => {
    const key = await walletReceiptStorageKey({
      userId: 1,
      sessionId: 'receipt-session-1',
    })
    if (!key) throw new Error('Web Crypto unavailable in receipt test')
    let storedAtOpen: unknown
    api.defaults.adapter = (async (config) => {
      if (config.method === 'post') {
        return {
          ...response(config, {
            out_trade_no: 'new-order',
            sign: 'fixture-signature',
          }),
          data: {
            message: 'success',
            url: 'https://pay.example.invalid/?token=fixture-token',
            data: { out_trade_no: 'new-order', sign: 'fixture-signature' },
          },
        }
      }
      return response(
        config,
        config.url === '/api/user/self'
          ? self()
          : { items: [order({ trade_no: 'new-order' })], total: 1 }
      )
    }) as AxiosAdapter
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {
      storedAtOpen = JSON.parse(window.sessionStorage.getItem(key) ?? 'null')
    })
    const { result } = renderHook(() => {
      const receipt = useWalletReceipt()
      return { receipt, payment: usePayment(receipt.beforeCheckoutOpen) }
    })
    await waitFor(() => expect(result.current.receipt.user).not.toBeNull())
    await act(async () => {
      expect(await result.current.payment.processPayment(10, 'alipay')).toBe(
        true
      )
    })

    expect(storedAtOpen).toEqual({
      tradeNo: 'new-order',
      startedAt: expect.any(Number),
    })
    expect(window.sessionStorage.getItem(key)).not.toContain(
      'fixture-signature'
    )
    expect(window.sessionStorage.getItem(key)).not.toContain('fixture-token')
    expect(key).not.toContain('receipt-session-1')
    const otherSession = await walletReceiptStorageKey({
      userId: 1,
      sessionId: 'new-login',
    })
    expect(loadCheckoutMarker(otherSession)).toBeNull()
    window.sessionStorage.setItem(
      key,
      JSON.stringify({
        tradeNo: 'new-order',
        startedAt: Date.now() - 31 * 60_000,
      })
    )
    expect(loadCheckoutMarker(key)).toBeNull()
  })
})

describe('wallet receipt and explicit administration', () => {
  function mountWallet(
    admin: boolean,
    showHistory: boolean,
    status: TopupRecord['status'] = 'pending'
  ) {
    signIn(1, admin ? 100 : 1)
    const requests: string[] = []
    api.defaults.adapter = (async (config) => {
      requests.push(`${config.method} ${config.url}`)
      const path = (config.url ?? '').split('?')[0]
      if (path === '/api/user/self') return response(config, self())
      if (path === '/api/user/topup/self') {
        return response(config, { items: [order({ status })], total: 1 })
      }
      if (path === '/api/user/topup') {
        return response(config, {
          items: [order({ user_id: 9, trade_no: 'admin-managed-order' })],
          total: 1,
        })
      }
      if (path === '/api/user/topup/info') {
        return response(config, {
          enable_online_topup: false,
          enable_stripe_topup: false,
          pay_methods: [],
          min_topup: 1,
          stripe_min_topup: 1,
          amount_options: [],
          discount: {},
        })
      }
      if (path === '/api/user/amount') return response(config, '1')
      if (path === '/api/user/aff') return response(config, 'test-affiliate')
      if (path === '/api/subscription/plans') return response(config, [])
      if (path === '/api/subscription/self') {
        return response(config, { subscriptions: [], all_subscriptions: [] })
      }
      if (path === '/api/status') {
        return response(config, { system_name: 'Test site', price: 1 })
      }
      throw new Error('Unexpected wallet test request')
    }) as AxiosAdapter
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    clients.push(client)
    render(
      <QueryClientProvider client={client}>
        <Wallet initialShowHistory={showHistory} />
      </QueryClientProvider>
    )
    return requests
  }

  it('opens only its own return history for an administrator and keeps explicit management reachable', async () => {
    const user = userEvent.setup()
    const requests = mountWallet(true, true)
    const history = await screen.findByRole('dialog', {
      name: 'My top-up records',
    })
    expect(await within(history).findByText('order-1')).toBeVisible()
    expect(
      requests.some((request) => request.startsWith('get /api/user/topup?'))
    ).toBe(false)
    expect(
      screen.queryByRole('button', { name: 'Complete Order' })
    ).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Close' }))
    await user.click(
      screen.getByRole('button', { name: 'Manage all top-up records' })
    )
    expect(await screen.findByText('admin-managed-order')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Complete Order' })).toBeVisible()
    expect(
      requests.some((request) =>
        request.startsWith('post /api/user/topup/complete')
      )
    ).toBe(false)
  })

  it('never offers administrator management to an ordinary wallet reader', async () => {
    const requests = mountWallet(false, false)
    expect(await screen.findByText('order-1')).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Manage all top-up records' })
    ).not.toBeInTheDocument()
    expect(
      requests.some((request) => request.startsWith('get /api/user/topup?'))
    ).toBe(false)
  })

  it('keeps the recharge form above the confirmation card while nothing is pending', async () => {
    mountWallet(false, false, 'success')

    const addFunds = await screen.findByText('Add Funds')
    const confirmation = await screen.findByLabelText('Top-up confirmation')
    expect(
      addFunds.compareDocumentPosition(confirmation) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it('raises the confirmation card above the recharge form while a top-up is pending', async () => {
    mountWallet(false, false, 'pending')

    const addFunds = await screen.findByText('Add Funds')
    const confirmation = await screen.findByLabelText('Top-up confirmation')
    expect(
      confirmation.compareDocumentPosition(addFunds) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })
})
