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
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AxiosError,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { AssistantConfirmationCard } from '../components/assistant-confirmation-card'
import type { AssistantConfirmation } from '../types'

const originalAdapter = api.defaults.adapter

function confirmation(): AssistantConfirmation {
  return {
    id: 'confirmation-1',
    kind: 'confirmation',
    actionId: 'pending-action',
    nonce: 'one-use-confirmation-nonce',
    summary: {
      kind: 'create_api_key',
      name: 'Development key',
      unlimited_quota: true,
      expired_days: 30,
    },
    expiresAt: Math.floor(Date.now() / 1000) + 300,
  }
}

beforeEach(() => {
  window.localStorage.clear()
  window.sessionStorage.clear()
  const now = Math.floor(Date.now() / 1000)
  useAuthStore.getState().auth.setBundle({
    access_token: 'local-test-access-token',
    token_type: 'Bearer',
    access_expires_at: now + 3600,
    user: { id: 1, username: 'alice', role: 1 },
    session: {
      sid: 'local-test-session',
      current: true,
      login_method: 'password',
      ip: '127.0.0.1',
      user_agent: 'UI test',
      created_at: now,
      last_active_at: now,
      expires_at: now + 3600,
    },
  })
})

afterEach(() => {
  cleanup()
  api.defaults.adapter = originalAdapter
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  window.localStorage.clear()
  window.sessionStorage.clear()
})

describe('assistant key confirmation', () => {
  it('submits only the nonce once, disables both actions while pending, and removes a saved key', async () => {
    const item = confirmation()
    const user = userEvent.setup()
    let complete: (reply: AxiosResponse) => void = () => {
      throw new Error('No action is pending')
    }
    const reply = new Promise<AxiosResponse>((resolve) => {
      complete = resolve
    })
    const adapter = vi.fn((_config: InternalAxiosRequestConfig) => reply)
    api.defaults.adapter = adapter
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
    render(<AssistantConfirmationCard item={item} writeEnabled />)
    expect(screen.getByText(item.summary.name)).toBeVisible()
    expect(screen.getByText('Expires in 30 days')).toBeVisible()

    await user.dblClick(
      screen.getByRole('button', { name: 'Confirm creation' })
    )
    await waitFor(() => expect(adapter).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Creating…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    const config = adapter.mock.calls[0][0]
    expect(config.url).toBe('/api/assistant/actions/pending-action/confirm')
    expect(config.method).toBe('post')
    expect(JSON.parse(config.data)).toEqual({ nonce: item.nonce })

    const key = 'sk-local-created-credential-only-for-this-test'
    await act(async () =>
      complete({
        status: 200,
        statusText: 'OK',
        headers: { 'Cache-Control': 'no-store' },
        config,
        data: {
          success: true,
          data: {
            token_id: 2,
            name: item.summary.name,
            key,
            created_time: 1,
            expired_time: -1,
          },
        },
      })
    )

    expect(await screen.findByText(key)).toBeVisible()
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    expect(scrollIntoView.mock.instances[0]).toContainElement(
      screen.getByText(key)
    )
    expect(screen.getByRole('button', { name: 'Copy API key' })).toBeEnabled()
    const writeClipboard = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockResolvedValue(undefined)
    await user.click(screen.getByRole('button', { name: 'Copy API key' }))
    await waitFor(() => expect(writeClipboard).toHaveBeenCalledWith(key))
    expect(window.localStorage.length).toBe(0)
    expect(window.sessionStorage.length).toBe(0)
    expect(JSON.stringify(item)).not.toContain(key)
    await user.click(screen.getByRole('button', { name: 'I saved the key' }))
    expect(screen.queryByText(key)).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Copy API key' })
    ).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('API key created')
    expect(
      screen.queryByRole('button', { name: 'Confirm creation' })
    ).not.toBeInTheDocument()
    expect(adapter).toHaveBeenCalledTimes(1)
  })

  it('shows the proposal quota and expiry faithfully before the user approves it', () => {
    const item = confirmation()
    item.summary.unlimited_quota = false
    item.summary.expired_days = null
    render(<AssistantConfirmationCard item={item} writeEnabled />)
    expect(screen.getByText('Limited quota')).toBeVisible()
    expect(screen.queryByText('Unlimited quota')).not.toBeInTheDocument()
    expect(screen.getByText('Never expires')).toBeVisible()
  })

  it.each([
    {
      status: 409,
      code: 'action_already_used',
      message: 'This action has been processed',
    },
    { status: 410, code: 'action_expired', message: 'This action expired' },
    {
      status: 401,
      code: 'login_required',
      message:
        'Could not complete this action. Check API keys before trying again.',
    },
  ])(
    'shows a terminal safe error after HTTP $status without replaying the action',
    async ({ status, code, message }) => {
      const openXHR = vi.spyOn(XMLHttpRequest.prototype, 'open')
      const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
        throw new AxiosError(
          'Untrusted upstream error',
          'ERR_BAD_REQUEST',
          config,
          undefined,
          {
            status,
            statusText: 'Rejected',
            config,
            headers: {},
            data: {
              code,
              message: 'private-provider detail and sk-do-not-display',
            },
          }
        )
      })
      api.defaults.adapter = adapter
      render(<AssistantConfirmationCard item={confirmation()} writeEnabled />)

      await userEvent.click(
        screen.getByRole('button', { name: 'Confirm creation' })
      )
      expect(await screen.findByRole('alert')).toHaveTextContent(message)
      expect(
        screen.queryByRole('button', { name: 'Confirm creation' })
      ).not.toBeInTheDocument()
      expect(
        screen.queryByText(/private-provider|sk-do-not-display/)
      ).not.toBeInTheDocument()
      expect(adapter).toHaveBeenCalledTimes(1)
      expect(openXHR).not.toHaveBeenCalled()
    }
  )

  it('makes an expired proposal terminal without sending a confirm request', async () => {
    const item = {
      ...confirmation(),
      expiresAt: Math.floor(Date.now() / 1000) - 1,
    }
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
      data: { success: true },
    }))
    api.defaults.adapter = adapter
    render(<AssistantConfirmationCard item={item} writeEnabled />)

    expect(await screen.findByRole('status')).toHaveTextContent(
      'This action expired'
    )
    expect(
      screen.queryByRole('button', { name: 'Confirm creation' })
    ).not.toBeInTheDocument()
    expect(adapter).not.toHaveBeenCalled()
  })

  it('disables creation when the write switch is off and still lets the user cancel', async () => {
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
      data: { success: true },
    }))
    api.defaults.adapter = adapter
    render(
      <AssistantConfirmationCard item={confirmation()} writeEnabled={false} />
    )
    expect(
      screen.getByRole('button', { name: 'Confirm creation' })
    ).toBeDisabled()
    expect(screen.getByText('Key creation is disabled')).toBeVisible()

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Cancelled')
    expect(adapter).toHaveBeenCalledTimes(1)
    const config = adapter.mock.calls[0][0]
    expect(config.url).toBe('/api/assistant/actions/pending-action/cancel')
    expect(config.method).toBe('post')
    expect(config.data).toBeUndefined()
  })

  it('aborts an unfinished confirmation when its card is unmounted', async () => {
    let complete: (reply: AxiosResponse) => void = () => {
      throw new Error('No action is pending')
    }
    const reply = new Promise<AxiosResponse>((resolve) => {
      complete = resolve
    })
    const adapter = vi.fn((_config: InternalAxiosRequestConfig) => reply)
    api.defaults.adapter = adapter
    const view = render(
      <AssistantConfirmationCard item={confirmation()} writeEnabled />
    )
    await userEvent.click(
      screen.getByRole('button', { name: 'Confirm creation' })
    )
    await waitFor(() => expect(adapter).toHaveBeenCalledTimes(1))
    const config = adapter.mock.calls[0][0]

    view.unmount()
    expect(config.signal?.aborted).toBe(true)
    await act(async () =>
      complete({
        status: 200,
        statusText: 'OK',
        config,
        headers: {},
        data: { success: true },
      })
    )
    expect(screen.queryByText(/sk-/)).not.toBeInTheDocument()
  })
})
