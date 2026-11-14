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
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AxiosError,
  CanceledError,
  type AxiosAdapter,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { getMySupportTicket } from '../api'
import { MySupportTickets } from '../components/my-support-tickets'
import type { MySupportTicket, MySupportTicketPage } from '../types'

const originalAdapter = api.defaults.adapter
const originalVisibility = Object.getOwnPropertyDescriptor(
  document,
  'visibilityState'
)
const clients: QueryClient[] = []

function signIn(userId = 1) {
  useAuthStore.getState().auth.setBundle({
    access_token: `test-session-${userId}`,
    token_type: 'Bearer',
    access_expires_at: 9999999999,
    user: { id: userId, username: `reader-${userId}`, role: 1 },
    session: {
      sid: `session-${userId}`,
      current: true,
      login_method: 'test',
      ip: '',
      user_agent: '',
      created_at: 1,
      last_active_at: 1,
      expires_at: 9999999999,
    },
  })
}

function ticket(overrides: Partial<MySupportTicket> = {}): MySupportTicket {
  return {
    id: 'ticket-1',
    status: 'open',
    question: 'Where is my top-up?',
    resolution: '',
    created_at: 1_700_000_000,
    updated_at: 1_700_000_000,
    resolved_at: 0,
    ...overrides,
  }
}

function page(
  items: MySupportTicket[],
  total = items.length,
  current = 1
): MySupportTicketPage {
  return { items, total, page: current, page_size: 10 }
}

function respond(config: InternalAxiosRequestConfig, data: unknown) {
  return {
    data: { success: true, data },
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  }
}

function renderTickets(initialTicketId?: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  clients.push(client)
  return render(
    <QueryClientProvider client={client}>
      <MySupportTickets initialTicketId={initialTicketId} />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  signIn()
  window.localStorage.clear()
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  })
})

afterEach(async () => {
  cleanup()
  for (const client of clients.splice(0)) {
    await client.cancelQueries()
    client.clear()
  }
  api.defaults.adapter = originalAdapter
  if (originalVisibility) {
    Object.defineProperty(document, 'visibilityState', originalVisibility)
  } else Reflect.deleteProperty(document, 'visibilityState')
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  vi.useRealTimers()
})

describe('my support requests', () => {
  it('loads a server-backed ticket and its reply without conversation cache', async () => {
    const user = userEvent.setup()
    const resolved = ticket({
      status: 'resolved',
      resolution: 'Your payment was confirmed.',
      resolved_at: 1_700_000_100,
    })
    api.defaults.adapter = (async (config) =>
      respond(
        config,
        config.url?.endsWith('/ticket-1') ? resolved : page([resolved])
      )) as AxiosAdapter
    const first = renderTickets()

    await user.click(
      await screen.findByRole('button', { name: /Where is my top-up/ })
    )
    expect(await screen.findByText('Your payment was confirmed.')).toBeVisible()
    expect(screen.getByText('Replied')).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Copy ticket number' })
    ).toBeVisible()
    first.unmount()

    renderTickets()
    await user.click(
      await screen.findByRole('button', { name: /Where is my top-up/ })
    )
    expect(await screen.findByText('Your payment was confirmed.')).toBeVisible()
    expect(window.localStorage.length).toBe(0)
  })

  it('strips operator-only fields from the read contract', async () => {
    api.defaults.adapter = (async (config) =>
      respond(config, {
        ...ticket(),
        user_id: 99,
        resolved_by: 7,
        sources: 'internal knowledge',
        attachments: '/private/support/path',
        answer_snapshot: 'operator-only snapshot',
      })) as AxiosAdapter

    const result = await getMySupportTicket('ticket-1')
    expect(result).toEqual(ticket())
  })

  it('shows an empty state and recovers from a failed initial load', async () => {
    const user = userEvent.setup()
    let fail = true
    api.defaults.adapter = (async (config) => {
      if (fail) {
        throw new AxiosError('network unavailable', 'ERR_NETWORK', config)
      }
      return respond(config, page([]))
    }) as AxiosAdapter
    renderTickets()

    expect(
      await screen.findByText('Could not load your support requests.')
    ).toBeVisible()
    fail = false
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('No support requests yet')).toBeVisible()
  })

  it('reads the next server page and can return to the first page', async () => {
    const user = userEvent.setup()
    api.defaults.adapter = (async (config) => {
      const second = config.params.p === 2
      return respond(
        config,
        page(
          [
            ticket({
              id: second ? 'ticket-2' : 'ticket-1',
              question: second ? 'Second page question' : 'First page question',
            }),
          ],
          11,
          second ? 2 : 1
        )
      )
    }) as AxiosAdapter
    renderTickets()

    expect(await screen.findByText('First page question')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Second page question')).toBeVisible()
    expect(screen.getByText('Page 2 of 2')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Previous' }))
    expect(await screen.findByText('First page question')).toBeVisible()
  })

  it('keeps a known reply readable when refreshing it fails', async () => {
    const user = userEvent.setup()
    let fail = false
    api.defaults.adapter = (async (config) => {
      if (fail) {
        throw new AxiosError('network unavailable', 'ERR_NETWORK', config)
      }
      return respond(
        config,
        ticket({
          status: 'resolved',
          resolution: 'The voice is ready to use.',
          resolved_at: 1_700_000_100,
        })
      )
    }) as AxiosAdapter
    renderTickets('ticket-1')
    expect(await screen.findByText('The voice is ready to use.')).toBeVisible()

    fail = true
    await user.click(screen.getByRole('button', { name: 'Refresh ticket' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The last saved reply is shown.'
    )
    expect(screen.getByText('The voice is ready to use.')).toBeVisible()
  })

  it('aborts an in-flight read when the view closes', async () => {
    let requestSignal: AbortSignal | undefined
    api.defaults.adapter = ((config) => {
      requestSignal = config.signal as AbortSignal
      return new Promise<AxiosResponse>((_resolve, reject) => {
        if (requestSignal?.aborted) reject(new CanceledError())
        else {
          requestSignal?.addEventListener(
            'abort',
            () => reject(new CanceledError()),
            { once: true }
          )
        }
      })
    }) as AxiosAdapter
    const view = renderTickets()
    await waitFor(() => expect(requestSignal).toBeDefined())

    view.unmount()
    expect(requestSignal?.aborted).toBe(true)
  })

  it('drops the previous account view before loading another account’s tickets', async () => {
    api.defaults.adapter = (async (config) => {
      const id =
        config.headers.get('Authorization') === 'Bearer test-session-2'
          ? '2'
          : '1'
      return respond(
        config,
        page([
          ticket({ id: `ticket-${id}`, question: `Account ${id} question` }),
        ])
      )
    }) as AxiosAdapter
    renderTickets()
    expect(await screen.findByText('Account 1 question')).toBeVisible()

    act(() => signIn(2))
    expect(screen.queryByText('Account 1 question')).not.toBeInTheDocument()
    expect(await screen.findByText('Account 2 question')).toBeVisible()
  })

  it('does not query ticket history after sign-out', async () => {
    let calls = 0
    api.defaults.adapter = (async (config) => {
      calls++
      return respond(config, page([]))
    }) as AxiosAdapter
    act(() => useAuthStore.getState().auth.reset())
    renderTickets()

    expect(
      screen.getByText('Sign in to view your support requests')
    ).toBeVisible()
    expect(calls).toBe(0)
  })

  it('polls an open visible ticket, pauses while hidden, and stops after the reply', async () => {
    vi.useFakeTimers()
    let calls = 0
    let resolved = false
    api.defaults.adapter = (async (config) => {
      calls++
      return respond(
        config,
        ticket(
          resolved
            ? {
                status: 'resolved',
                resolution: 'The problem is fixed.',
                resolved_at: 1_700_000_100,
              }
            : {}
        )
      )
    }) as AxiosAdapter
    const view = renderTickets('ticket-1')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(screen.getByText('Awaiting reply')).toBeVisible()

    act(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    const hiddenCalls = calls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(calls).toBe(hiddenCalls)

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
    resolved = true
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_001)
    })
    expect(screen.getByText('The problem is fixed.')).toBeVisible()
    expect(screen.getByText('Replied')).toBeVisible()
    const resolvedCalls = calls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000)
    })
    expect(calls).toBe(resolvedCalls)
    view.unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(calls).toBe(resolvedCalls)
  })
})
