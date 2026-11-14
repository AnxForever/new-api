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
import i18next from 'i18next'
import type { SSEOptions } from 'sse.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useAuthStore } from '@/stores/auth-store'

import * as assistantApi from '../api'
import { useAssistantChat } from '../hooks/use-assistant-chat'
import type { AssistantSource } from '../types'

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
  window.localStorage.clear()
  window.sessionStorage.clear()
  signIn()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const reference: AssistantSource = {
  id: 'help-studio',
  title: 'Instruction text that belongs only to the source disclosure',
  url: '/studio/#help',
  revision: 3,
  reviewed_at: '2026-11-10T08:00:00Z',
}

describe('verified clarification replies', () => {
  const clarificationKey =
    'More verified information is needed. Which page or client are you using, and where are you stuck? Account credits and permissions need support to verify them. Do not send API keys or recordings.'
  const translatedClarification =
    '还需要核实信息。你在使用哪个页面或客户端，具体卡在哪一步？账户额度和权限需要人工核查。请勿发送 API Key 或录音。'
  let previousLanguage: string
  let previousChineseBundle: Record<string, unknown> | null

  beforeEach(() => {
    previousLanguage = i18next.language
    previousChineseBundle = i18next.hasResourceBundle('zh', 'translation')
      ? structuredClone(i18next.getResourceBundle('zh', 'translation'))
      : null
    i18next.addResourceBundle(
      'zh',
      'translation',
      {
        [clarificationKey]: translatedClarification,
        'Unexpected message key': '这条任意翻译不应被使用',
      },
      true,
      true
    )
  })

  afterEach(async () => {
    i18next.removeResourceBundle('zh', 'translation')
    if (previousChineseBundle) {
      i18next.addResourceBundle('zh', 'translation', previousChineseBundle)
    }
    await i18next.changeLanguage(previousLanguage)
  })

  it('translates the approved clarification in the language current at arrival and sends that actual question in later history', async () => {
    const { result } = renderHook(() => useAssistantChat())
    await act(async () => {
      await result.current.sendMessage('Can you fix my voice access?')
    })
    await i18next.changeLanguage('zh')
    act(() => {
      runtime.sources[0].emit(
        'delta',
        JSON.stringify({
          text: 'Unverified draft: paid access already active.',
        })
      )
      runtime.sources[0].emit(
        'delta',
        JSON.stringify({
          text: 'Unverified: your permission has been restored.',
          message_key: clarificationKey,
        })
      )
      runtime.sources[0].emit('done', JSON.stringify({ finish_reason: 'stop' }))
    })
    expect(result.current.items).toContainEqual(
      expect.objectContaining({
        kind: 'assistant',
        content: translatedClarification,
      })
    )
    expect(result.current.items.some((item) => item.kind === 'error')).toBe(
      false
    )
    await act(async () => {
      await result.current.sendMessage('我在音色工坊卡住了')
    })
    const payload = JSON.parse(String(runtime.sources[1].options.payload))
    expect(payload.messages.at(-2)).toEqual({
      role: 'assistant',
      content: translatedClarification,
    })
    expect(String(runtime.sources[1].options.payload)).not.toContain(
      'your permission has been restored'
    )
    expect(String(runtime.sources[1].options.payload)).not.toContain(
      'paid access already active'
    )
  })

  it.each([
    {
      label: 'customization goal',
      messageKey:
        'What would you like to customize: adjust speech settings, clone your own voice, or choose an existing voice?',
      translation:
        '你想自定义什么：调整语音设置、克隆自己的音色，还是选择已有音色？',
    },
    {
      label: 'client protocol',
      messageKey:
        'Which TTS client and protocol are you using: OpenAI-compatible TTS or an ElevenLabs-compatible interface? The settings differ.',
      translation:
        '你使用的是哪个 TTS 客户端和协议：OpenAI 兼容 TTS，还是 ElevenLabs 兼容接口？两者配置不同。',
    },
    {
      label: 'voice origin',
      messageKey:
        'Which voice do you mean: your own clone, a public clone on this site, an external community voice, or a preset? Visibility and previews do not verify synthesis access.',
      translation:
        '你指的是哪类音色：自己克隆的音色、本站公开克隆音色、站外社区音色，还是预设音色？可见或能试听，并不代表拥有合成权限。',
    },
    {
      label: 'clone verification capability boundary',
      messageKey:
        "I can explain the voice rules, but I cannot verify a specific clone's current completion or synthesis permission. Check its status in Voice Studio or ask support; do not send API keys or recordings.",
      translation:
        '我可以解释音色使用规则，但目前无法核验某个克隆音色是否已完成，或是否拥有合成权限。请在音色工坊查看状态，或联系客服；请勿发送 API 密钥或录音。',
    },
    {
      label: 'protocol setup capability boundary',
      messageKey:
        "I do not have verified setup steps for this client protocol on this site. Tell support the client name and selected protocol. Do not copy another protocol's settings or send API keys.",
      translation:
        '我目前没有本站针对该客户端协议的已核实配置步骤。请向客服提供客户端名称和所选协议。请勿照搬其他协议的配置，也不要发送 API 密钥。',
    },
    {
      label: 'voice entry path clarification',
      messageKey:
        "On this site, open Voice Studio at /voice-studio. If you mean a third-party client's voice settings, tell me the client name and the page you are on.",
      translation:
        '在本站，请打开音色工坊（/voice-studio）。如果你指的是第三方客户端的音色设置，请告诉我客户端名称，以及你当前所在的页面。',
    },
  ])(
    'renders the approved $label template as a localized assistant reply',
    async ({ messageKey, translation }) => {
      i18next.addResourceBundle(
        'zh',
        'translation',
        { [messageKey]: translation },
        true,
        true
      )
      const { result } = renderHook(() => useAssistantChat())
      await act(async () => {
        await result.current.sendMessage('Voice help')
      })
      await i18next.changeLanguage('zh')
      act(() => {
        runtime.sources[0].emit(
          'delta',
          JSON.stringify({ text: messageKey, message_key: messageKey })
        )
        runtime.sources[0].emit(
          'done',
          JSON.stringify({ finish_reason: 'stop' })
        )
      })
      expect(result.current.items).toContainEqual(
        expect.objectContaining({ kind: 'assistant', content: translation })
      )
    }
  )

  it('keeps ordinary model text unchanged when no trusted message key is supplied', async () => {
    await i18next.changeLanguage('zh')
    const { result } = renderHook(() => useAssistantChat())
    await act(async () => {
      await result.current.sendMessage('Question')
    })
    act(() => {
      runtime.sources[0].emit(
        'delta',
        JSON.stringify({ text: clarificationKey })
      )
      runtime.sources[0].emit('done', JSON.stringify({ finish_reason: 'stop' }))
    })
    expect(result.current.items).toContainEqual(
      expect.objectContaining({ kind: 'assistant', content: clarificationKey })
    )
  })

  it('ignores an unknown message key and keeps the normal text reply', async () => {
    await i18next.changeLanguage('zh')
    const { result } = renderHook(() => useAssistantChat())
    await act(async () => {
      await result.current.sendMessage('Question')
    })
    act(() => {
      runtime.sources[0].emit(
        'delta',
        JSON.stringify({
          text: 'A normal answer with unknown metadata.',
          message_key: 'Unexpected message key',
        })
      )
      runtime.sources[0].emit('done', JSON.stringify({ finish_reason: 'stop' }))
    })
    expect(result.current.items).toContainEqual(
      expect.objectContaining({
        kind: 'assistant',
        content: 'A normal answer with unknown metadata.',
      })
    )
    expect(result.current.items.some((item) => item.kind === 'error')).toBe(
      false
    )
  })
})

describe('assistant reference lifecycle', () => {
  it.each(['before', 'after'] as const)(
    'associates references arriving %s the answer with that answer only',
    async (timing) => {
      const { result } = renderHook(() => useAssistantChat())
      await act(async () => {
        await result.current.sendMessage('How do I use Studio?')
      })
      const source = runtime.sources[0]
      act(() => {
        if (timing === 'before') {
          source.emit('sources', JSON.stringify({ sources: [reference] }))
        }
        source.emit('delta', JSON.stringify({ text: 'Open Studio.' }))
        if (timing === 'after') {
          source.emit('sources', JSON.stringify({ sources: [reference] }))
        }
        source.emit('delta', JSON.stringify({ text: ' Use your account.' }))
        source.emit('done', JSON.stringify({ finish_reason: 'stop' }))
      })
      expect(
        result.current.items.filter((item) => item.kind === 'assistant')
      ).toEqual([
        expect.objectContaining({
          content: 'Open Studio. Use your account.',
          sources: [reference],
        }),
      ])
      expect(result.current.items.some((item) => item.kind === 'error')).toBe(
        false
      )
    }
  )

  it('keeps the next model request text-only and does not inherit references across turns or late events', async () => {
    const { result } = renderHook(() => useAssistantChat())
    await act(async () => {
      await result.current.sendMessage('First question')
    })
    const previous = runtime.sources[0]
    act(() => {
      previous.emit('sources', JSON.stringify({ sources: [reference] }))
      previous.emit('delta', JSON.stringify({ text: 'First answer.' }))
      previous.emit('done', JSON.stringify({ finish_reason: 'stop' }))
    })
    await act(async () => {
      await result.current.sendMessage('Second question')
    })
    const current = runtime.sources[1]
    const payload = JSON.parse(String(current.options.payload))
    expect(payload).toMatchObject({
      messages: [
        { role: 'user', content: 'First question' },
        { role: 'assistant', content: 'First answer.' },
        { role: 'user', content: 'Second question' },
      ],
    })
    expect(payload.conversation_id).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
    expect(payload.turn_id).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
    expect(payload.turn_id).not.toBe(payload.conversation_id)
    act(() => {
      previous.emit(
        'sources',
        JSON.stringify({ sources: [{ ...reference, title: 'late metadata' }] })
      )
      current.emit('delta', JSON.stringify({ text: 'Second answer.' }))
      current.emit('done', JSON.stringify({ finish_reason: 'stop' }))
    })
    const answers = result.current.items.filter(
      (item) => item.kind === 'assistant'
    )
    expect(answers[0]).toMatchObject({
      content: 'First answer.',
      sources: [reference],
    })
    expect(answers[1]).toMatchObject({ content: 'Second answer.', sources: [] })
  })

  it.each(['empty', 'malformed', 'unsafe'] as const)(
    'clears %s optional provenance without stopping a normal answer',
    async (kind) => {
      const { result } = renderHook(() => useAssistantChat())
      await act(async () => {
        await result.current.sendMessage('Question')
      })
      const source = runtime.sources[0]
      act(() => {
        source.emit('sources', JSON.stringify({ sources: [reference] }))
        source.emit('delta', JSON.stringify({ text: 'The answer' }))
        let data = JSON.stringify({ sources: [] })
        if (kind === 'malformed') data = '{invalid'
        if (kind === 'unsafe') {
          data = JSON.stringify({
            sources: [{ ...reference, url: '//outside.example' }],
          })
        }
        source.emit('sources', data)
        source.emit('delta', JSON.stringify({ text: ' continues.' }))
        source.emit('done', JSON.stringify({ finish_reason: 'stop' }))
      })
      expect(result.current.items).toContainEqual(
        expect.objectContaining({
          content: 'The answer continues.',
          sources: [],
        })
      )
      expect(result.current.items.some((item) => item.kind === 'error')).toBe(
        false
      )
      expect(result.current.isStreaming).toBe(false)
    }
  )

  it('replaces repeated source snapshots without duplicating references', async () => {
    const { result } = renderHook(() => useAssistantChat())
    await act(async () => {
      await result.current.sendMessage('Question')
    })
    const source = runtime.sources[0]
    act(() => {
      source.emit('delta', JSON.stringify({ text: 'The answer.' }))
      source.emit(
        'sources',
        JSON.stringify({ sources: [reference, reference] })
      )
      source.emit('sources', JSON.stringify({ sources: [reference] }))
      source.emit('done', JSON.stringify({ finish_reason: 'stop' }))
    })
    expect(result.current.items).toContainEqual(
      expect.objectContaining({ kind: 'assistant', sources: [reference] })
    )
  })

  it('keeps each account conversation under its own storage key and never leaks it', async () => {
    const { result } = renderHook(() => useAssistantChat())
    await act(async () => {
      await result.current.sendMessage('Question')
    })
    const source = runtime.sources[0]
    act(() => {
      source.emit('sources', JSON.stringify({ sources: [reference] }))
      source.emit('delta', JSON.stringify({ text: 'Private answer.' }))
      source.emit('done', JSON.stringify({ finish_reason: 'stop' }))
    })
    const saved = JSON.parse(
      window.localStorage.getItem('assistant-conversation:v1:1') ?? 'null'
    )
    expect(saved).not.toBeNull()
    expect(JSON.stringify(saved)).toContain('Private answer.')

    act(() => signIn(2))
    expect(result.current.items).toEqual([])
    expect(
      window.localStorage.getItem('assistant-conversation:v1:2')
    ).toBeNull()
    expect(JSON.stringify(result.current.items)).not.toContain(
      'Private answer.'
    )
    // The first account's chat remains available to that account.
    expect(
      JSON.stringify(
        JSON.parse(
          window.localStorage.getItem('assistant-conversation:v1:1') ?? 'null'
        )
      )
    ).toContain('Private answer.')
  })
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
    const payload = JSON.parse(String(source.options.payload))
    expect(payload).toMatchObject({
      messages: [{ role: 'user', content: 'My balance?' }],
    })
    expect(payload.conversation_id).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
    expect(payload.turn_id).toMatch(/^[A-Za-z0-9_-]{1,64}$/)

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

  it('marks the answer as handed off when the support tool reports a ticket', async () => {
    const { result } = renderHook(() => useAssistantChat())
    await act(async () => {
      await result.current.sendMessage('Refund did not arrive')
    })
    const source = runtime.sources[0]
    act(() => {
      source.emit(
        'tool',
        JSON.stringify({ name: 'request_human_support', status: 'running' })
      )
      source.emit(
        'tool',
        JSON.stringify({ name: 'request_human_support', status: 'completed' })
      )
      // The handoff tool sends a support-only delta before the model's prose.
      source.emit(
        'delta',
        JSON.stringify({
          support: { ticket_id: 'ticket-9', cooldown_until: 2000000000 },
        })
      )
      source.emit('delta', JSON.stringify({ text: '已转交站长。' }))
      source.emit('done', JSON.stringify({ finish_reason: 'stop' }))
    })
    expect(
      result.current.items.filter((item) => item.kind === 'assistant')
    ).toEqual([
      expect.objectContaining({
        content: '已转交站长。',
        support: { ticketId: 'ticket-9', cooldownUntil: 2000000000 },
      }),
    ])
    expect(result.current.items.some((item) => item.kind === 'error')).toBe(
      false
    )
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

describe('assistant conversation cache', () => {
  const storageKey = (userId: number) => `assistant-conversation:v1:${userId}`

  it('restores the previous conversation after the panel remounts', async () => {
    const first = renderHook(() => useAssistantChat())
    await act(async () => {
      await first.result.current.sendMessage('Question')
    })
    act(() => {
      runtime.sources[0].emit(
        'delta',
        JSON.stringify({ text: 'Saved answer.' })
      )
      runtime.sources[0].emit('done', JSON.stringify({ finish_reason: 'stop' }))
    })
    first.unmount()

    const second = renderHook(() => useAssistantChat())
    expect(second.result.current.items).toContainEqual(
      expect.objectContaining({ kind: 'user', content: 'Question' })
    )
    expect(second.result.current.items).toContainEqual(
      expect.objectContaining({ kind: 'assistant', content: 'Saved answer.' })
    )
    expect(second.result.current.restoredIncomplete).toBe(false)
    expect(runtime.sources).toHaveLength(1)
  })

  it('marks a conversation closed mid-answer as incomplete', async () => {
    const first = renderHook(() => useAssistantChat())
    await act(async () => {
      await first.result.current.sendMessage('Question')
    })
    act(() => {
      runtime.sources[0].emit(
        'delta',
        JSON.stringify({ text: 'Partial answer' })
      )
    })
    first.unmount()

    const second = renderHook(() => useAssistantChat())
    expect(second.result.current.restoredIncomplete).toBe(true)
    expect(second.result.current.items).toContainEqual(
      expect.objectContaining({ kind: 'assistant', content: 'Partial answer' })
    )
    second.unmount()

    const third = renderHook(() => useAssistantChat())
    expect(third.result.current.restoredIncomplete).toBe(true)
    expect(third.result.current.items).toContainEqual(
      expect.objectContaining({ kind: 'assistant', content: 'Partial answer' })
    )
    expect(runtime.sources).toHaveLength(1)
  })

  it.each(['network failure', 'timeout'])(
    'restores a partial answer as incomplete after %s',
    async (failure) => {
      if (failure === 'timeout') vi.useFakeTimers()
      const first = renderHook(() => useAssistantChat())
      await act(async () => {
        await first.result.current.sendMessage('Question')
      })
      act(() => {
        runtime.sources[0].emit(
          'delta',
          JSON.stringify({ text: 'Partial answer' })
        )
        if (failure === 'timeout') vi.advanceTimersByTime(310_000)
        else runtime.sources[0].emit('error', undefined, { responseCode: 502 })
      })
      expect(first.result.current.isStreaming).toBe(false)
      expect(
        first.result.current.items.some((item) => item.kind === 'error')
      ).toBe(true)
      first.unmount()

      const second = renderHook(() => useAssistantChat())
      expect(second.result.current.restoredIncomplete).toBe(true)
      expect(second.result.current.items).toContainEqual(
        expect.objectContaining({
          kind: 'assistant',
          content: 'Partial answer',
        })
      )
      expect(runtime.sources).toHaveLength(1)
      await act(async () => {
        await second.result.current.sendMessage('Please continue')
      })
      expect(second.result.current.restoredIncomplete).toBe(false)
      act(() => {
        runtime.sources[1].emit(
          'delta',
          JSON.stringify({ text: 'Complete answer' })
        )
        runtime.sources[1].emit(
          'done',
          JSON.stringify({ finish_reason: 'stop' })
        )
      })
      second.unmount()

      const third = renderHook(() => useAssistantChat())
      expect(third.result.current.restoredIncomplete).toBe(false)
    }
  )

  it.each([
    ['feedback', 'remount'],
    ['support', 'remount'],
    ['feedback', 'clear'],
    ['support', 'clear'],
    ['feedback', 'account switch'],
    ['support', 'account switch'],
  ])('ignores stale %s callbacks after %s', async (operation, boundary) => {
    vi.useFakeTimers()
    const first = renderHook(() => useAssistantChat())
    await act(async () => {
      await first.result.current.sendMessage('Original question')
    })
    act(() => {
      runtime.sources[0].emit(
        'delta',
        JSON.stringify({ text: 'Original answer' })
      )
      runtime.sources[0].emit('done', JSON.stringify({ finish_reason: 'stop' }))
    })
    const answer = first.result.current.items.find(
      (item) => item.kind === 'assistant'
    )
    expect(answer).toBeDefined()
    if (!answer) throw new Error('Missing original assistant response')
    let settle: () => void = () => undefined
    const feedback = vi.spyOn(assistantApi, 'submitAssistantFeedback')
    const support = vi.spyOn(assistantApi, 'submitAssistantSupportTicket')
    if (operation === 'feedback') {
      feedback.mockReturnValue(
        new Promise((_, reject) => {
          settle = () => reject(new Error('late feedback failure'))
        })
      )
    } else {
      support.mockReturnValue(
        new Promise((resolve) => {
          settle = () =>
            resolve({
              ticketId: 'saved-ticket',
              cooldownUntil: 2_000_000_000,
              deduped: false,
            })
        })
      )
    }
    let pending: Promise<unknown> | undefined
    act(() => {
      pending =
        operation === 'feedback'
          ? first.result.current.submitFeedback(answer.id, 'solved')
          : first.result.current.submitSupportTicket(answer.id, new FormData())
    })
    const signal =
      operation === 'feedback'
        ? feedback.mock.calls[0][1]
        : support.mock.calls[0][1]
    let current = first
    if (boundary === 'remount') {
      first.unmount()
      current = renderHook(() => useAssistantChat())
    } else if (boundary === 'clear') {
      act(() => first.result.current.clear())
    } else {
      act(() => signIn(2))
    }
    await act(async () => {
      await current.result.current.sendMessage('New question')
    })
    act(() => {
      runtime.sources[1].emit('delta', JSON.stringify({ text: 'New answer' }))
      runtime.sources[1].emit('done', JSON.stringify({ finish_reason: 'stop' }))
    })
    const ownerId = boundary === 'account switch' ? 2 : 1
    const cached = window.localStorage.getItem(storageKey(ownerId))
    const currentItems = current.result.current.items
    // A late reply arrives beyond the normal cache-write throttle window.
    vi.advanceTimersByTime(1000)
    await act(async () => {
      settle()
      await pending
    })
    expect(window.localStorage.getItem(storageKey(ownerId))).toBe(cached)
    expect(current.result.current.items).toEqual(currentItems)
    expect(signal?.aborted).toBe(true)
  })

  it('deletes the cached conversation when the user clears the chat', async () => {
    const { result } = renderHook(() => useAssistantChat())
    await act(async () => {
      await result.current.sendMessage('Question')
    })
    act(() => {
      runtime.sources[0].emit('delta', JSON.stringify({ text: 'Answer.' }))
      runtime.sources[0].emit('done', JSON.stringify({ finish_reason: 'stop' }))
    })
    expect(window.localStorage.getItem(storageKey(1))).not.toBeNull()

    act(() => result.current.clear())
    expect(window.localStorage.getItem(storageKey(1))).toBeNull()
    expect(result.current.items).toEqual([])
  })

  it('never writes confirmation nonces to the cache', async () => {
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
        })
      )
    )
    const raw = window.localStorage.getItem(storageKey(1)) ?? ''
    expect(raw).not.toContain('private-nonce')
    expect(raw).not.toContain('pending-action')
  })

  it('ignores and removes an expired cached conversation', () => {
    window.localStorage.setItem(
      storageKey(1),
      JSON.stringify({
        version: 1,
        conversationId: 'expired-conversation',
        updatedAt: Date.now() - 8 * 24 * 60 * 60 * 1000,
        items: [{ id: 'turn:user', kind: 'user', content: 'old question' }],
      })
    )
    const { result } = renderHook(() => useAssistantChat())
    expect(result.current.items).toEqual([])
    expect(window.localStorage.getItem(storageKey(1))).toBeNull()
  })
})
