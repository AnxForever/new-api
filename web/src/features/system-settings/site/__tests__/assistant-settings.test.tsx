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
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'

import { SettingsPageProvider } from '../../components/settings-page-context'
import {
  getOptionValue,
  useSystemOptions,
} from '../../hooks/use-system-options'
import type { AssistantSettings, UpdateOptionRequest } from '../../types'
import { AssistantSettingsSection } from '../assistant-settings-section'

const defaults: AssistantSettings = {
  'assistant_setting.enabled': false,
  'assistant_setting.knowledge_enabled': false,
  'assistant_setting.knowledge_entries': '[]',
  'assistant_setting.model': 'glm-4.5-flash',
  'assistant_setting.group': 'default',
  'assistant_setting.channel_id': 0,
  'assistant_setting.daily_limit': 20,
  'assistant_setting.max_tool_rounds': 3,
  'assistant_setting.max_history_messages': 12,
  'assistant_setting.max_input_chars': 2000,
  'assistant_setting.max_output_tokens': 800,
  'assistant_setting.max_concurrent': 50,
  'assistant_setting.allow_write_actions': true,
  'assistant_setting.confirm_ttl_seconds': 300,
  'assistant_setting.temperature': 0.3,
  'assistant_setting.request_timeout_seconds': 90,
  'assistant_setting.system_prompt': '',
}

function LiveSettings() {
  const query = useSystemOptions()
  return (
    <AssistantSettingsSection
      defaultValues={getOptionValue(query.data?.data, defaults)}
    />
  )
}

async function renderSettings(
  overrides: Partial<AssistantSettings> = {},
  live = false
) {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  })
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  function Fixture() {
    const [container, setContainer] = useState<HTMLDivElement | null>(null)
    return (
      <QueryClientProvider client={client}>
        <div ref={setContainer} />
        <SettingsPageProvider actionsContainer={container}>
          {live ? (
            <LiveSettings />
          ) : (
            <AssistantSettingsSection
              defaultValues={{ ...defaults, ...overrides }}
            />
          )}
        </SettingsPageProvider>
      </QueryClientProvider>
    )
  }
  const route = createRootRoute({ component: Fixture })
  const router = createRouter({
    routeTree: route,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  render(<RouterProvider router={router} />)
  return { invalidate }
}

beforeEach(() => {
  vi.spyOn(api, 'put').mockResolvedValue({
    data: { success: true, message: '' },
  })
})

describe('AI Assistant settings', () => {
  it('saves model and zero daily limit as strings before enabling, then refreshes status', async () => {
    const put = vi.mocked(api.put)
    const user = userEvent.setup()
    const { invalidate } = await renderSettings()
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled()
    await user.click(
      screen.getByRole('switch', { name: 'Enable AI Assistant' })
    )
    await user.clear(screen.getByRole('textbox', { name: 'Model' }))
    await user.type(
      screen.getByRole('textbox', { name: 'Model' }),
      'tool-model'
    )
    fireEvent.change(
      screen.getByRole('spinbutton', { name: 'Daily questions per user' }),
      {
        target: { value: '0' },
      }
    )
    await user.click(
      screen.getByRole('switch', { name: 'Allow API key creation' })
    )
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))

    await waitFor(() => expect(put).toHaveBeenCalledTimes(4))
    expect(
      put.mock.calls.map(([, body]) => body as UpdateOptionRequest)
    ).toEqual([
      { key: 'assistant_setting.model', value: 'tool-model' },
      { key: 'assistant_setting.daily_limit', value: '0' },
      { key: 'assistant_setting.allow_write_actions', value: 'false' },
      { key: 'assistant_setting.enabled', value: 'true' },
    ])
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['status'] })
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Save Changes' })
      ).toBeDisabled()
    )
  })

  it.each([
    ['Daily questions per user', '-1'],
    ['Maximum tool rounds', '1.5'],
    ['Maximum output tokens', '4097'],
    ['Confirmation expiry (seconds)', '59'],
  ])(
    'rejects an out-of-range or fractional %s and exposes the error to assistive technology',
    async (label, value) => {
      const user = userEvent.setup()
      await renderSettings()
      const input = screen.getByRole('spinbutton', { name: label })
      fireEvent.change(input, { target: { value } })
      await user.click(screen.getByRole('button', { name: 'Save Changes' }))

      await waitFor(() => expect(input).toHaveAttribute('aria-invalid', 'true'))
      expect(input).toHaveAccessibleDescription(/Enter a whole number between/)
      expect(api.put).not.toHaveBeenCalled()
    }
  )

  it('disables controls during save and does not enable after a configuration failure', async () => {
    let failSave: (reason: Error) => void = () => undefined
    vi.mocked(api.put).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failSave = reject
        })
    )
    const user = userEvent.setup()
    await renderSettings()
    await user.click(
      screen.getByRole('switch', { name: 'Enable AI Assistant' })
    )
    await user.clear(screen.getByRole('textbox', { name: 'Model' }))
    await user.type(
      screen.getByRole('textbox', { name: 'Model' }),
      'tool-model'
    )
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Saving...' })).toBeDisabled()
    )
    expect(screen.getByRole('textbox', { name: 'Model' })).toBeDisabled()
    expect(
      screen.getByRole('switch', { name: 'Enable AI Assistant' })
    ).toHaveAttribute('aria-disabled', 'true')
    expect(
      screen.getByRole('button', { name: 'Add knowledge entry' })
    ).toBeDisabled()
    expect(
      screen.getByRole('button', { name: 'Import public FAQ as drafts' })
    ).toBeDisabled()
    await act(async () => failSave(new Error('Request failed')))

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled()
    )
    expect(screen.getByRole('textbox', { name: 'Model' })).toHaveValue(
      'tool-model'
    )
    expect(
      vi
        .mocked(api.put)
        .mock.calls.map(([, body]) => body as UpdateOptionRequest)
    ).toEqual([{ key: 'assistant_setting.model', value: 'tool-model' }])
  })

  it('restores the built-in prompt only after an explicit save', async () => {
    const user = userEvent.setup()
    await renderSettings({
      'assistant_setting.system_prompt': 'Custom support instructions',
    })
    await user.click(screen.getByRole('button', { name: 'Restore defaults' }))

    expect(screen.getByRole('textbox', { name: 'System prompt' })).toHaveValue(
      ''
    )
    expect(api.put).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))

    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/api/option/', {
        key: 'assistant_setting.system_prompt',
        value: '',
      })
    )
  })

  it('disables the assistant before saving other configuration changes', async () => {
    const user = userEvent.setup()
    await renderSettings({ 'assistant_setting.enabled': true })
    await user.clear(screen.getByRole('textbox', { name: 'Model' }))
    await user.type(
      screen.getByRole('textbox', { name: 'Model' }),
      'tool-model'
    )
    await user.click(
      screen.getByRole('switch', { name: 'Enable AI Assistant' })
    )
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))

    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2))
    expect(
      vi
        .mocked(api.put)
        .mock.calls.map(([, body]) => body as UpdateOptionRequest)
    ).toEqual([
      { key: 'assistant_setting.enabled', value: 'false' },
      { key: 'assistant_setting.model', value: 'tool-model' },
    ])
  })

  it('keeps entry authoring local until Save Changes and saves the catalog before enabling knowledge', async () => {
    const user = userEvent.setup()
    await renderSettings()
    await user.click(
      screen.getByRole('button', { name: 'Add knowledge entry' })
    )
    await user.type(
      screen.getByRole('textbox', { name: 'Knowledge title' }),
      'Public guide'
    )
    await user.type(
      screen.getByRole('textbox', { name: 'Public help content' }),
      'Open the public documentation.'
    )
    await user.click(screen.getByRole('button', { name: 'Apply entry' }))
    await screen.findByText('Public guide')
    expect(api.put).not.toHaveBeenCalled()
    await user.click(
      screen.getByRole('switch', { name: 'Use reviewed knowledge' })
    )
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))

    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2))
    const requests = vi
      .mocked(api.put)
      .mock.calls.map(([, body]) => body as UpdateOptionRequest)
    expect(requests.map((request) => request.key)).toEqual([
      'assistant_setting.knowledge_entries',
      'assistant_setting.knowledge_enabled',
    ])
    expect(JSON.parse(String(requests[0].value))[0]).toMatchObject({
      title: 'Public guide',
      revision: 1,
    })
    expect(requests[1].value).toBe('true')
  })

  it('allows disabling knowledge while preserving malformed stored entries', async () => {
    const user = userEvent.setup()
    await renderSettings({
      'assistant_setting.knowledge_enabled': true,
      'assistant_setting.knowledge_entries': '{broken catalog}',
    })
    await user.click(
      screen.getByRole('switch', { name: 'Use reviewed knowledge' })
    )
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))

    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1))
    expect(api.put).toHaveBeenCalledWith('/api/option/', {
      key: 'assistant_setting.knowledge_enabled',
      value: 'false',
    })
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Existing knowledge data has been preserved.'
    )
  })

  it('refuses to enable knowledge while the stored catalog is malformed', async () => {
    const user = userEvent.setup()
    await renderSettings({
      'assistant_setting.knowledge_entries': '{broken catalog}',
    })
    await user.click(
      screen.getByRole('switch', { name: 'Use reviewed knowledge' })
    )
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))

    await waitFor(() =>
      expect(
        screen.getAllByText('Assistant knowledge must be a valid entry list')
          .length
      ).toBeGreaterThan(0)
    )
    expect(api.put).not.toHaveBeenCalled()
  })

  it('keeps all knowledge controls disabled when the catalog save refreshes defaults before the enable request finishes', async () => {
    const saved: Record<string, string | boolean | number> = { ...defaults }
    const get = vi.spyOn(api, 'get').mockImplementation(async () => ({
      data: {
        success: true,
        data: Object.entries(saved).map(([key, value]) => ({
          key,
          value: String(value),
        })),
      },
    }))
    let finishEnable: () => void = () => undefined
    vi.mocked(api.put).mockImplementation(async (_url, body) => {
      const request = body as UpdateOptionRequest
      if (request.key === 'assistant_setting.knowledge_enabled') {
        await new Promise<void>((resolve) => {
          finishEnable = resolve
        })
      }
      saved[request.key] = request.value
      return { data: { success: true, message: '' } } as never
    })
    const user = userEvent.setup()
    await renderSettings({}, true)
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1))
    await user.click(
      screen.getByRole('button', { name: 'Add knowledge entry' })
    )
    await user.type(
      screen.getByRole('textbox', { name: 'Knowledge title' }),
      'Public guide'
    )
    await user.type(
      screen.getByRole('textbox', { name: 'Public help content' }),
      'Open the public documentation.'
    )
    await user.click(screen.getByRole('button', { name: 'Apply entry' }))
    await screen.findByText('Public guide')
    await user.click(
      screen.getByRole('switch', { name: 'Use reviewed knowledge' })
    )
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2))

    expect(
      screen.getByRole('button', { name: 'Add knowledge entry' })
    ).toBeDisabled()
    expect(
      screen.getByRole('switch', { name: 'Use reviewed knowledge' })
    ).toHaveAttribute('aria-disabled', 'true')
    await act(async () => finishEnable())
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Add knowledge entry' })
      ).toBeEnabled()
    )
  })
})
