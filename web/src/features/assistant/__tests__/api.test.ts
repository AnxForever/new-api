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
import { AxiosError, type AxiosAdapter } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import {
  AssistantRequestError,
  cancelAssistantAction,
  confirmAssistantAction,
  getMySupportTicket,
  getMySupportTickets,
  parseAssistantEvent,
} from '../api'

const originalAdapter = api.defaults.adapter

beforeEach(() => {
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  useAuthStore.getState().auth.setBundle({
    access_token: 'private-access-credential',
    token_type: 'Bearer',
    access_expires_at: 9999999999,
    user: { id: 1, username: 'test', role: 1 },
    session: {
      sid: 'session-1',
      current: true,
      login_method: 'test',
      ip: '',
      user_agent: '',
      created_at: 1,
      last_active_at: 1,
      expires_at: 9999999999,
    },
  })
})

describe('cancellable support history reads', () => {
  const ticket = {
    id: 'ticket-1',
    status: 'resolved',
    question: 'Own support question',
    resolution: 'The operator has replied.',
    created_at: 1,
    updated_at: 2,
    resolved_at: 2,
  }

  it.each([
    [
      'list',
      (signal: AbortSignal) => getMySupportTickets({}, signal),
      { page: 1, page_size: 10, total: 1, items: [ticket] },
    ],
    [
      'detail',
      (signal: AbortSignal) => getMySupportTicket('ticket-1', signal),
      ticket,
    ],
  ] as const)(
    'starts a new %s request while an aborted same-URL request is settling',
    async (_name, load, data) => {
      let releaseFirst = () => {}
      let requests = 0
      const adapter = vi.fn<AxiosAdapter>((config) => {
        requests++
        return new Promise((resolve) => {
          const response = {
            data: { success: true, data },
            status: 200,
            statusText: 'OK',
            headers: {},
            config,
          }
          if (requests === 1) releaseFirst = () => resolve(response)
          else resolve(response)
        })
      })
      api.defaults.adapter = adapter
      const controller = new AbortController()
      const first = load(controller.signal).catch((error: unknown) => error)
      await vi.waitFor(() => expect(adapter).toHaveBeenCalledTimes(1))
      controller.abort()
      const reopened = load(new AbortController().signal).catch(
        (error: unknown) => error
      )
      try {
        await vi.waitFor(() => expect(adapter).toHaveBeenCalledTimes(2))
        expect(await reopened).toEqual(data)
      } finally {
        releaseFirst()
        expect(await first).toMatchObject({ code: 'ERR_CANCELED' })
        await reopened
      }
    }
  )
})

describe('assistant clarification message keys', () => {
  it.each([
    {
      label: 'the existing evidence request',
      messageKey:
        'More verified information is needed. Which page or client are you using, and where are you stuck? Account credits and permissions need support to verify them. Do not send API keys or recordings.',
    },
    {
      label: 'the customization goal question',
      messageKey:
        'What would you like to customize: adjust speech settings, clone your own voice, or choose an existing voice?',
    },
    {
      label: 'the client protocol question',
      messageKey:
        'Which TTS client and protocol are you using: OpenAI-compatible TTS or an ElevenLabs-compatible interface? The settings differ.',
    },
    {
      label: 'the voice origin question',
      messageKey:
        'Which voice do you mean: your own clone, a public clone on this site, an external community voice, or a preset? Visibility and previews do not verify synthesis access.',
    },
    {
      label: 'the clone verification capability boundary',
      messageKey:
        "I can explain the voice rules, but I cannot verify a specific clone's current completion or synthesis permission. Check its status in Voice Studio or ask support; do not send API keys or recordings.",
    },
    {
      label: 'the protocol setup capability boundary',
      messageKey:
        "I do not have verified setup steps for this client protocol on this site. Tell support the client name and selected protocol. Do not copy another protocol's settings or send API keys.",
    },
    {
      label: 'the voice entry path clarification',
      messageKey:
        "On this site, open Voice Studio at /voice-studio. If you mean a third-party client's voice settings, tell me the client name and the page you are on.",
    },
  ])('preserves $label as an approved localization key', ({ messageKey }) => {
    expect(
      parseAssistantEvent(
        'delta',
        JSON.stringify({ text: messageKey, message_key: messageKey })
      )
    ).toEqual({
      type: 'delta',
      data: { text: messageKey, message_key: messageKey },
    })
  })

  it.each([
    { label: 'an unrelated existing translation key', messageKey: 'Sign in' },
    { label: 'an object', messageKey: { key: 'Sign in' } },
    { label: 'a numeric value', messageKey: 1 },
  ])(
    'discards $label while preserving ordinary response text',
    ({ messageKey }) => {
      const event = parseAssistantEvent(
        'delta',
        JSON.stringify({
          text: 'Ordinary model response',
          message_key: messageKey,
        })
      )
      expect(event).toMatchObject({
        type: 'delta',
        data: { text: 'Ordinary model response' },
      })
      expect(
        event.type === 'delta' ? event.data.message_key : null
      ).toBeUndefined()
    }
  )
})

describe('assistant confirmation name length', () => {
  const proposal = {
    action_id: 'pending',
    nonce: 'one-time-nonce',
    kind: 'create_api_key',
    summary: {
      kind: 'create_api_key',
      name: '',
      unlimited_quota: true,
      expired_days: null,
    },
    expires_at: 2000000000,
  }

  it.each([30, 50])(
    'accepts a confirmation name with %i Unicode code points including surrogate pairs',
    (length) => {
      const name = '🔑'.repeat(length)
      const event = parseAssistantEvent(
        'confirmation',
        JSON.stringify({
          ...proposal,
          summary: { ...proposal.summary, name },
        })
      )
      expect(event).toMatchObject({
        type: 'confirmation',
        data: { summary: { name } },
      })
    }
  )

  it.each([
    { label: 'empty', name: '' },
    { label: '51-code-point', name: '🔑'.repeat(51) },
  ])('rejects a $label confirmation name', ({ name }) => {
    expect(() =>
      parseAssistantEvent(
        'confirmation',
        JSON.stringify({
          ...proposal,
          summary: { ...proposal.summary, name },
        })
      )
    ).toThrow(AssistantRequestError)
  })
})

afterEach(() => {
  api.defaults.adapter = originalAdapter
})

describe('assistant action requests', () => {
  it('confirms with the nonce alone and returns the credential only to its caller', async () => {
    const key = {
      token_id: 1,
      name: 'my-key',
      key: 'test-created-key',
      created_time: 1,
      expired_time: -1,
    }
    const adapter = vi.fn<AxiosAdapter>(async (config) => ({
      data: { success: true, data: { ...key, private_channel: 'hidden' } },
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    }))
    api.defaults.adapter = adapter
    await expect(
      confirmAssistantAction('pending/action', 'one-time-nonce')
    ).resolves.toEqual(key)
    const config = adapter.mock.calls[0][0]
    expect(config.url).toBe('/api/assistant/actions/pending%2Faction/confirm')
    expect(JSON.parse(config.data)).toEqual({ nonce: 'one-time-nonce' })
    expect(config.singleUseAuthorization).toBe(true)
    expect(config.skipAuthRefresh).toBe(true)
    expect(config.headers.get('Cache-Control')).toContain('no-store')
  })

  it('does not replay confirmation after 401 and excludes nonce and request credentials from its error', async () => {
    const adapter = vi.fn<AxiosAdapter>(async (config) => {
      throw new AxiosError(
        'private-upstream-error',
        'ERR_BAD_REQUEST',
        config,
        undefined,
        {
          data: { message: 'private-provider-info' },
          status: 401,
          statusText: 'Unauthorized',
          headers: {},
          config,
        }
      )
    })
    api.defaults.adapter = adapter
    const error = await confirmAssistantAction(
      'pending',
      'private-one-time-nonce'
    ).catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(AssistantRequestError)
    expect(error).toMatchObject({
      code: 'login_required',
      status: 401,
      messageKey: 'Sign in to chat',
    })
    expect(adapter).toHaveBeenCalledTimes(1)
    const serialized = JSON.stringify(error)
    expect(serialized).not.toContain('private-one-time-nonce')
    expect(serialized).not.toContain('private-access-credential')
    expect(serialized).not.toContain('private-provider-info')
    expect(serialized).not.toContain('private-upstream-error')
  })

  it.each([
    [409, 'action_already_used', 'This action has been processed'],
    [410, 'action_expired', 'This action expired'],
    [403, 'action_forbidden', 'This action could not be verified'],
  ])(
    'maps an action failure with HTTP %i to a safe message key',
    async (status, code, messageKey) => {
      api.defaults.adapter = async (config) => {
        throw new AxiosError(
          'private-failure',
          'ERR_BAD_REQUEST',
          config,
          undefined,
          {
            data: { code, message: 'private-failure' },
            status: Number(status),
            statusText: 'Failure',
            headers: {},
            config,
          }
        )
      }
      await expect(
        confirmAssistantAction('pending', 'nonce')
      ).rejects.toMatchObject({ code, status, messageKey })
    }
  )

  it('cancels without sending a nonce or action payload', async () => {
    const adapter = vi.fn<AxiosAdapter>(async (config) => ({
      data: { success: true },
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    }))
    api.defaults.adapter = adapter
    await expect(cancelAssistantAction('pending')).resolves.toBeUndefined()
    const config = adapter.mock.calls[0][0]
    expect(config.url).toBe('/api/assistant/actions/pending/cancel')
    expect(config.data).toBeUndefined()
    expect(config.skipAuthRefresh).toBe(true)
  })

  it('treats malformed success bodies as failures rather than claiming a key was created', async () => {
    api.defaults.adapter = async (config) => ({
      data: { success: true, data: { name: 'my-key' } },
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    })
    await expect(
      confirmAssistantAction('pending', 'nonce')
    ).rejects.toBeInstanceOf(AssistantRequestError)
  })

  it('cancels an abandoned request without returning any credential', async () => {
    const controller = new AbortController()
    controller.abort()
    const adapter = vi.fn<AxiosAdapter>()
    api.defaults.adapter = adapter
    await expect(
      confirmAssistantAction('pending', 'nonce', controller.signal)
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(adapter).not.toHaveBeenCalled()
  })
})
