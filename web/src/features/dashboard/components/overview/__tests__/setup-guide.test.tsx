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
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'
import { useSystemConfigStore } from '@/stores/system-config-store'

import { OverviewDashboard } from '../overview-dashboard'

const storageKey = 'dashboard_overview_setup_guide_expanded'
let client: QueryClient
let keyLookupError: Error | null
let modelLookupError: Error | null
let pendingModels: Promise<string[]> | null
let keyItems: {
  id: number
  name: string
  key: string
  status: number
  group: string
  model_limits_enabled?: boolean
  model_limits?: string
  auto_groups?: string[] | null
  expired_time?: number
  unlimited_quota?: boolean
  remain_quota?: number
}[]
let groupModels: Record<string, string[]>

beforeEach(() => {
  window.localStorage.clear()
  useSystemConfigStore.setState(useSystemConfigStore.getInitialState(), true)
  useAuthStore.getState().auth.setUser({
    id: 1,
    username: 'dashboard-user',
    role: 1,
    quota: 1000000,
    used_quota: 1000,
    request_count: 1,
    group: '对话',
  })
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  keyLookupError = null
  modelLookupError = null
  pendingModels = null
  keyItems = [
    { id: 1, name: 'App key', key: 'masked', status: 1, group: '对话' },
  ]
  groupModels = { 对话: ['gpt-4o-mini'], 生图: [], 语音: [] }
  vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
    const modelParams = config?.params as
      | { group?: string; purpose?: string }
      | undefined
    switch (url) {
      case '/api/token/?p=1&size=10':
        if (keyLookupError) throw keyLookupError
        return {
          data: {
            success: true,
            data: {
              items: keyItems,
            },
          },
        }
      case '/api/status':
        return {
          data: {
            data: {
              api_info_enabled: false,
              announcements_enabled: false,
              faq_enabled: false,
              uptime_kuma_enabled: false,
            },
          },
        }
      case '/api/user/models':
        if (modelLookupError) throw modelLookupError
        if (pendingModels) {
          return { data: { success: true, data: await pendingModels } }
        }
        return {
          data: {
            success: true,
            data:
              modelParams?.purpose === 'chat'
                ? (groupModels[String(modelParams.group)] ?? [])
                : ['gpt-4o-mini'],
          },
        }
      case '/api/data/self':
        return { data: { success: true, data: [] } }
      default:
        throw new Error(`Unexpected dashboard request: ${url}`)
    }
  })
})

afterEach(() => {
  cleanup()
  client.clear()
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  useSystemConfigStore.setState(useSystemConfigStore.getInitialState(), true)
  window.localStorage.clear()
})

async function renderOverview() {
  const router = createRouter({
    routeTree: createRootRoute({ component: OverviewDashboard }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
}

describe('overview setup guide', () => {
  it('links the core workspaces and opens the external studios in a new tab', async () => {
    window.localStorage.setItem(storageKey, 'expanded')
    await renderOverview()

    // Base UI renders these as links with `role="button"`, so scope by the
    // "Recommended actions" card instead of querying by link role.
    const recommendedActions = (await screen.findByText('Recommended actions'))
      .parentElement?.parentElement
    expect(recommendedActions).not.toBeNull()

    const links = [
      ...(recommendedActions?.querySelectorAll<HTMLAnchorElement>('a[href]') ??
        []),
    ]
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/keys',
      '/voice-studio',
      '/studio/',
      '/wallet',
      '/usage-logs',
      '/pricing',
      '/docs/',
    ])

    for (const link of links.filter((candidate) =>
      ['/studio/', '/docs/'].includes(candidate.getAttribute('href') ?? '')
    )) {
      expect(link).toHaveAttribute('target', '_blank')
      expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    }
  })

  it('uses the selected key group and chat purpose before offering a ready-to-run request', async () => {
    keyItems[0].group = '文本套餐'
    groupModels.文本套餐 = ['claude-sonnet-4-6']
    window.localStorage.setItem(storageKey, 'expanded')
    await renderOverview()

    expect(
      await screen.findByRole('button', { name: 'Copy ready-to-run curl' })
    ).toBeVisible()
    expect(api.get).toHaveBeenCalledWith('/api/user/models', {
      params: { group: '文本套餐', purpose: 'chat' },
    })
    expect(screen.getByTitle(/"model":"claude-sonnet-4-6"/)).toBeVisible()
    expect(screen.queryByTitle(/"model":"gpt-4o-mini"/)).not.toBeInTheDocument()
  })

  it.each([
    ['生图', 'Open image studio', '/studio/'],
    ['语音', 'Open voice studio', '/voice-studio'],
  ])(
    'guides a %s key to its workspace instead of offering an invalid chat request',
    async (group, label, href) => {
      keyItems[0].group = group
      window.localStorage.setItem(storageKey, 'expanded')
      await renderOverview()

      expect(
        await screen.findByRole('button', { name: label })
      ).toHaveAttribute('href', href)
      expect(
        screen.queryByRole('button', { name: 'Copy ready-to-run curl' })
      ).not.toBeInTheDocument()
      expect(screen.queryByTitle(/\/chat\/completions/)).not.toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: 'Create a chat API key' })
      ).toHaveAttribute('href', '/keys')
    }
  )

  it('selects a model from the key allowlist rather than the first model in its group', async () => {
    keyItems[0].model_limits_enabled = true
    keyItems[0].model_limits = 'claude-sonnet-4-6'
    groupModels.对话 = ['gpt-4o-mini', 'claude-sonnet-4-6']
    window.localStorage.setItem(storageKey, 'expanded')
    await renderOverview()

    expect(
      await screen.findByRole('button', { name: 'Copy ready-to-run curl' })
    ).toBeVisible()
    expect(screen.getByTitle(/"model":"claude-sonnet-4-6"/)).toBeVisible()
    expect(screen.queryByTitle(/"model":"gpt-4o-mini"/)).not.toBeInTheDocument()
  })

  it('does not offer a request when the key allowlist has no confirmed chat model', async () => {
    keyItems[0].model_limits_enabled = true
    keyItems[0].model_limits = 'gpt-image-2'
    window.localStorage.setItem(storageKey, 'expanded')
    await renderOverview()

    expect(
      await screen.findByText('No chat model is confirmed for this API key.')
    ).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Copy ready-to-run curl' })
    ).not.toBeInTheDocument()
  })

  it('does not invent a fallback request when the model lookup fails', async () => {
    modelLookupError = new Error('Model lookup unavailable')
    window.localStorage.setItem(storageKey, 'expanded')
    await renderOverview()

    expect(
      await screen.findByText('Could not load chat models for this API key.')
    ).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Copy ready-to-run curl' })
    ).not.toBeInTheDocument()
  })

  it('waits for model access before enabling request copying', async () => {
    let resolveModels: (models: string[]) => void = () => undefined
    pendingModels = new Promise((resolve) => {
      resolveModels = resolve
    })
    window.localStorage.setItem(storageKey, 'expanded')
    await renderOverview()

    expect(await screen.findByText('Checking chat model access…')).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Copy ready-to-run curl' })
    ).not.toBeInTheDocument()
    await act(async () => {
      resolveModels(['gpt-4o-mini'])
    })
    expect(
      await screen.findByRole('button', { name: 'Copy ready-to-run curl' })
    ).toBeVisible()
  })

  it('uses only the explicit groups of an Auto key when preparing its chat request', async () => {
    keyItems[0].group = 'auto'
    keyItems[0].auto_groups = ['生图', '对话']
    groupModels.auto = ['not-in-this-key']
    window.localStorage.setItem(storageKey, 'expanded')
    await renderOverview()

    expect(
      await screen.findByRole('button', { name: 'Copy ready-to-run curl' })
    ).toBeVisible()
    expect(api.get).toHaveBeenCalledWith('/api/user/models', {
      params: { group: '生图', purpose: 'chat' },
    })
    expect(api.get).toHaveBeenCalledWith('/api/user/models', {
      params: { group: '对话', purpose: 'chat' },
    })
    expect(api.get).not.toHaveBeenCalledWith('/api/user/models', {
      params: { group: 'auto', purpose: 'chat' },
    })
    expect(screen.getByTitle(/"model":"gpt-4o-mini"/)).toBeVisible()
  })

  it('uses the account group explicitly when the selected key inherits it', async () => {
    keyItems[0].group = ''
    window.localStorage.setItem(storageKey, 'expanded')
    await renderOverview()

    expect(
      await screen.findByRole('button', { name: 'Copy ready-to-run curl' })
    ).toBeVisible()
    expect(api.get).toHaveBeenCalledWith('/api/user/models', {
      params: { group: '对话', purpose: 'chat' },
    })
  })

  it('does not offer a request using a disabled API key', async () => {
    keyItems[0].status = 2
    window.localStorage.setItem(storageKey, 'expanded')
    await renderOverview()

    expect(await screen.findByText('Needs API key')).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Copy ready-to-run curl' })
    ).not.toBeInTheDocument()
    expect(api.get).not.toHaveBeenCalledWith(
      '/api/user/models',
      expect.anything()
    )
  })

  it.each([
    { reason: 'expired', expired_time: 1 },
    { reason: 'out of quota', unlimited_quota: false, remain_quota: 0 },
  ])(
    'skips a key that is known to be $reason before preparing the request',
    async (unusable) => {
      keyItems = [
        { ...keyItems[0], name: 'Unavailable key', ...unusable },
        {
          ...keyItems[0],
          id: 2,
          name: 'Valid chat key',
          group: '文本套餐',
          expired_time: -1,
          unlimited_quota: true,
          remain_quota: 0,
        },
      ]
      groupModels.文本套餐 = ['claude-sonnet-4-6']
      window.localStorage.setItem(storageKey, 'expanded')
      await renderOverview()

      expect(
        await screen.findByRole('button', { name: 'Copy ready-to-run curl' })
      ).toBeVisible()
      expect(screen.getByText('Valid chat key')).toBeVisible()
      expect(api.get).toHaveBeenCalledWith('/api/user/models', {
        params: { group: '文本套餐', purpose: 'chat' },
      })
      expect(screen.getByTitle(/"model":"claude-sonnet-4-6"/)).toBeVisible()
    }
  )

  it('shows usage first and only a header entry when setup is complete', async () => {
    await renderOverview()

    const toggle = await screen.findByRole('button', { name: 'Setup guide' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(
      screen.getAllByRole('heading').map((heading) => heading.textContent)
    ).toEqual(['Overview', 'Usage at a glance'])
    expect(screen.queryByText('Setup guide complete')).not.toBeInTheDocument()
    expect(screen.queryByText('Setup progress: 3/3')).not.toBeInTheDocument()
    for (const name of ['API Keys', 'Channels', 'Usage Logs', 'Pricing']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    }
    const panel = document.getElementById(
      toggle.getAttribute('aria-controls') ?? ''
    )
    expect(panel).toBeInTheDocument()
    expect(panel).not.toBeVisible()
  })

  it('toggles the completed guide with the keyboard and restores focus after hiding it', async () => {
    const user = userEvent.setup()
    await renderOverview()
    const toggle = await screen.findByRole('button', { name: 'Setup guide' })

    await user.tab()
    expect(toggle).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(
      document.getElementById(toggle.getAttribute('aria-controls') ?? '')
    ).toBeVisible()
    expect(
      screen.getByRole('heading', {
        name: 'Build on your API gateway in minutes',
      })
    ).toBeVisible()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^API Keys/ })).toBeVisible()
    )

    await user.keyboard(' ')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveFocus()
    await user.click(toggle)
    await user.click(screen.getByRole('button', { name: 'Hide setup guide' }))
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveFocus()
  })

  it('restores the completed guide preference after remounting', async () => {
    const user = userEvent.setup()
    const first = await renderOverview()
    await user.click(await screen.findByRole('button', { name: 'Setup guide' }))
    first.unmount()

    const second = await renderOverview()
    expect(
      await screen.findByRole('button', { name: 'Setup guide' })
    ).toHaveAttribute('aria-expanded', 'true')
    await user.click(screen.getByRole('button', { name: 'Hide setup guide' }))
    second.unmount()

    await renderOverview()
    expect(
      await screen.findByRole('button', { name: 'Setup guide' })
    ).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Setup guide complete')).not.toBeInTheDocument()
  })

  it('keeps the existing progress banner when an incomplete guide is manually collapsed', async () => {
    const user = userEvent.setup()
    useAuthStore
      .getState()
      .auth.setUser({ id: 1, username: 'new-user', role: 1 })
    await renderOverview()

    await user.click(
      await screen.findByRole('button', { name: 'Hide setup guide' })
    )
    expect(screen.getByText('Setup progress: 1/3')).toBeVisible()
    expect(
      screen.getByText('Setup guide is collapsed. Expand it anytime.')
    ).toBeVisible()
    expect(screen.getByRole('button', { name: 'API Keys' })).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Setup guide' })
    ).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Show setup guide' }))
    expect(
      screen.getByRole('button', { name: 'Hide setup guide' })
    ).toBeVisible()
  })

  it('removes the collapsed progress banner when the remaining setup step completes', async () => {
    useAuthStore.getState().auth.setUser({
      id: 1,
      username: 'dashboard-user',
      role: 1,
      quota: 1000000,
    })
    window.localStorage.setItem(storageKey, 'collapsed')
    await renderOverview()
    expect(await screen.findByText('Setup progress: 2/3')).toBeVisible()

    act(() => {
      useAuthStore.getState().auth.setUser({
        id: 1,
        username: 'dashboard-user',
        role: 1,
        quota: 1000000,
        request_count: 1,
      })
    })
    expect(
      await screen.findByRole('button', { name: 'Setup guide' })
    ).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(/Setup progress:/)).not.toBeInTheDocument()
  })

  it('does not show a completed setup entry when the key lookup fails', async () => {
    keyLookupError = new Error('Key lookup unavailable')
    await renderOverview()

    expect(
      await screen.findByRole('button', { name: 'Hide setup guide' })
    ).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Setup guide' })
    ).not.toBeInTheDocument()
  })
})
