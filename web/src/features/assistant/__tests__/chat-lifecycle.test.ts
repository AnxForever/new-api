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
import { act, renderHook } from '@testing-library/react'
import type { SSEOptions } from 'sse.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useAuthStore } from '@/stores/auth-store'

import { useAssistantChat } from '../hooks/use-assistant-chat'

type StreamEvent = Event & {
  data?: unknown
  readyState?: number
  responseCode?: number
}

const runtime = vi.hoisted(() => ({
  sources: [] as FakeSource[],
  getHeaders: vi.fn<() => Promise<Record<string, string>>>(),
}))

class FakeSource {
  readonly listeners = new Map<string, ((event: StreamEvent) => void)[]>()
  closed = false
  started = false

  constructor(
    readonly url: string,
    readonly options: SSEOptions
  ) {
    runtime.sources.push(this)
  }

  addEventListener(type: string, listener: (event: StreamEvent) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  emit(
    type: string,
    data?: unknown,
    fields?: { responseCode?: number; readyState?: number }
  ): void {
    const event = Object.assign(new Event(type), { data, ...fields })
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }

  stream(): void {
    this.started = true
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.emit('abort')
    this.emit('readystatechange', undefined, { readyState: 2 })
  }
}

vi.mock('sse.js', () => ({
  SSE: class {
    constructor(url: string, options: SSEOptions) {
      return new FakeSource(url, options)
    }
  },
}))
vi.mock('@/lib/api', () => ({
  getFreshAuthHeaders: runtime.getHeaders,
  api: { post: vi.fn() },
}))

function signIn(userId = 1, sid = `session-${userId}`): void {
  useAuthStore.getState().auth.setBundle({
    access_token: 'test-access',
    token_type: 'Bearer',
    access_expires_at: 9999999999,
    user: { id: userId, username: `user-${userId}`, role: 1 },
    session: {
      sid,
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

beforeEach(() => {
  runtime.sources.length = 0
  runtime.getHeaders.mockResolvedValue({
    Authorization: 'Bearer refreshed-token',
  })
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  signIn()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('assistant chat lifecycle', () => {
  it('does not start requests for guests or whitespace-only messages', async () => {
    useAuthStore.getState().auth.reset()
    const { result } = renderHook(() => useAssistantChat())
    expect(await result.current.sendMessage('hello')).toBe(false)
    act(() => signIn())
    expect(await result.current.sendMessage('   ')).toBe(false)
    expect(runtime.getHeaders).not.toHaveBeenCalled()
    expect(runtime.sources).toHaveLength(0)
  })

  it('waits for refreshed auth and handles quota, tool status, whole answer and done without reconnection', async () => {
    const { result } = renderHook(() => useAssistantChat())
    await act(async () => {
      await result.current.sendMessage('My balance?')
    })
    const source = runtime.sources[0]
    expect(source.started).toBe(true)
    expect(source.options).toMatchObject({
      start: false,
      autoReconnect: false,
      withCredentials: true,
      method: 'POST',
    })
    expect(source.options.headers?.Authorization).toBe('Bearer refreshed-token')
    expect(JSON.parse(String(source.options.payload))).toEqual({
      messages: [{ role: 'user', content: 'My balance?' }],
    })

    act(() => {
      source.emit(
        'meta',
        JSON.stringify({ remaining: 19, limit: 20, reset_at: 2000000000 })
      )
      source.emit(
        'tool',
        JSON.stringify({ name: 'get_my_balance', status: 'running' })
      )
      source.emit(
        'tool',
        JSON.stringify({ name: 'get_my_balance', status: 'completed' })
      )
      source.emit(
        'delta',
        JSON.stringify({ text: 'Your balance is 10 credits.' })
      )
      source.emit('done', JSON.stringify({ finish_reason: 'stop' }))
    })
    expect(result.current.quota).toEqual({
      remaining: 19,
      limit: 20,
      resetAt: 2000000000,
    })
    expect(result.current.items.filter((item) => item.kind === 'tool')).toEqual(
      [expect.objectContaining({ name: 'get_my_balance', status: 'completed' })]
    )
    expect(result.current.items).toContainEqual(
      expect.objectContaining({
        kind: 'assistant',
        content: 'Your balance is 10 credits.',
      })
    )
    expect(result.current.items.some((item) => item.kind === 'error')).toBe(
      false
    )
    expect(result.current.isStreaming).toBe(false)
    expect(source.closed).toBe(true)
  })

  it('redacts pasted credentials before keeping user text or sending the payload', async () => {
    const secret = `sk-${'X'.repeat(32)}`
    const { result } = renderHook(() => useAssistantChat())
    await act(async () => {
      await result.current.sendMessage(`This key failed: ${secret}`)
    })
    expect(JSON.stringify(result.current.items)).not.toContain(secret)
    expect(runtime.sources[0].options.payload).not.toContain(secret)
    expect(result.current.items[0]).toMatchObject({
      content: 'This key failed: [REDACTED]',
    })
  })

  it('prevents a rapid duplicate submit while credentials are still refreshing', async () => {
    let resolveHeaders: (headers: Record<string, string>) => void = () =>
      undefined
    runtime.getHeaders.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveHeaders = resolve
      })
    )
    const { result } = renderHook(() => useAssistantChat())
    let pending: Promise<boolean> | undefined
    act(() => {
      pending = result.current.sendMessage('first')
    })
    expect(result.current.isStreaming).toBe(true)
    expect(await result.current.sendMessage('second')).toBe(false)
    await act(async () => {
      resolveHeaders({})
      await pending
    })
    expect(runtime.sources).toHaveLength(1)
    expect(
      result.current.items.filter((item) => item.kind === 'user')
    ).toHaveLength(1)
  })

  it('closing during auth refresh prevents the late refresh from creating a stream', async () => {
    let resolveHeaders: (headers: Record<string, string>) => void = () =>
      undefined
    runtime.getHeaders.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveHeaders = resolve
      })
    )
    const { result, unmount } = renderHook(() => useAssistantChat())
    let pending: Promise<boolean> | undefined
    act(() => {
      pending = result.current.sendMessage('first')
    })
    unmount()
    await act(async () => {
      resolveHeaders({})
      await pending
    })
    expect(runtime.sources).toHaveLength(0)
  })

  it('ignores events from a closed request after a new question has started', async () => {
    const { result } = renderHook(() => useAssistantChat())
    await act(async () => {
      await result.current.sendMessage('first')
    })
    const old = runtime.sources[0]
    act(() => result.current.stop())
    await act(async () => {
      await result.current.sendMessage('second')
    })
    act(() => {
      old.emit('delta', JSON.stringify({ text: 'stale answer' }))
      old.emit('assistant_error', JSON.stringify({ code: 'assistant_busy' }))
      runtime.sources[1].emit(
        'delta',
        JSON.stringify({ text: 'current answer' })
      )
      runtime.sources[1].emit('done', JSON.stringify({ finish_reason: 'stop' }))
    })
    expect(JSON.stringify(result.current.items)).not.toContain('stale answer')
    expect(result.current.items).toContainEqual(
      expect.objectContaining({ content: 'current answer' })
    )
    expect(result.current.items.some((item) => item.kind === 'error')).toBe(
      false
    )
  })

  it('keeps confirmation nonces out of later model history and ignores unknown credential fields', async () => {
    const { result } = renderHook(() => useAssistantChat())
    await act(async () => {
      await result.current.sendMessage('Create a key')
    })
    act(() =>
      runtime.sources[0].emit(
        'confirmation',
        JSON.stringify({
          action_id: 'pending-action',
          nonce: 'private-nonce',
          kind: 'create_api_key',
          expires_at: 2000000000,
          summary: {
            kind: 'create_api_key',
            name: 'test',
            unlimited_quota: true,
            expired_days: null,
          },
          key: 'must-not-enter-chat',
        })
      )
    )
    expect(result.current.isStreaming).toBe(false)
    expect(result.current.items).toContainEqual(
      expect.objectContaining({
        kind: 'confirmation',
        actionId: 'pending-action',
      })
    )
    expect(JSON.stringify(result.current.items)).not.toContain(
      'must-not-enter-chat'
    )
    await act(async () => {
      await result.current.sendMessage('What next?')
    })
    expect(String(runtime.sources[1].options.payload)).not.toContain(
      'private-nonce'
    )
    expect(String(runtime.sources[1].options.payload)).not.toContain(
      'pending-action'
    )
  })

  it('clears private conversation and quota when the account changes and discards late events', async () => {
    const { result } = renderHook(() => useAssistantChat())
    await act(async () => {
      await result.current.sendMessage('My private question')
    })
    const source = runtime.sources[0]
    act(() => {
      source.emit(
        'meta',
        JSON.stringify({ remaining: 19, limit: 20, reset_at: 2000000000 })
      )
      signIn(2)
      source.emit('delta', JSON.stringify({ text: 'old private answer' }))
    })
    expect(source.closed).toBe(true)
    expect(result.current.items).toEqual([])
    expect(result.current.quota).toBeNull()
    expect(result.current.isStreaming).toBe(false)
  })

  it('maps pre-SSE daily-limit failures without exposing server text', async () => {
    const { result } = renderHook(() => useAssistantChat())
    await act(async () => {
      await result.current.sendMessage('hello')
    })
    act(() =>
      runtime.sources[0].emit(
        'error',
        JSON.stringify({
          code: 'daily_limit_reached',
          message: 'private-upstream-detail',
          limit: 1,
          reset_at: 2000000000,
        }),
        { responseCode: 429 }
      )
    )
    expect(result.current.quota).toEqual({
      remaining: 0,
      limit: 1,
      resetAt: 2000000000,
    })
    expect(result.current.items).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        code: 'daily_limit_reached',
        messageKey: 'Daily limit reached',
      })
    )
    expect(JSON.stringify(result.current.items)).not.toContain(
      'private-upstream-detail'
    )
    expect(result.current.isStreaming).toBe(false)
  })

  it.each(['malformed', 'truncated'] as const)(
    'reports a safe error for a %s stream',
    async (failure) => {
      const { result } = renderHook(() => useAssistantChat())
      await act(async () => {
        await result.current.sendMessage('hello')
      })
      act(() => {
        if (failure === 'malformed') {
          runtime.sources[0].emit('delta', '{secret invalid json')
        } else {
          runtime.sources[0].emit('readystatechange', undefined, {
            readyState: 2,
          })
        }
      })
      expect(result.current.items).toContainEqual(
        expect.objectContaining({ kind: 'error', code: 'invalid_response' })
      )
      expect(result.current.isStreaming).toBe(false)
      expect(runtime.sources[0].closed).toBe(true)
    }
  )

  it('stops a proxy connection that never sends a terminal event', async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useAssistantChat())
    await act(async () => {
      await result.current.sendMessage('hello')
    })
    act(() => vi.advanceTimersByTime(310_000))
    expect(result.current.items).toContainEqual(
      expect.objectContaining({ code: 'assistant_timeout' })
    )
    expect(result.current.isStreaming).toBe(false)
    expect(runtime.sources[0].closed).toBe(true)
  })
})
