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
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { STATUS_QUERY_KEY } from '@/lib/status-query'
import { useAuthStore } from '@/stores/auth-store'

import {
  AssistantHeaderSlot,
  AssistantLauncherProvider,
} from '../components/assistant-launcher'

const originalAdapter = api.defaults.adapter
const originalInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
let client: QueryClient

beforeEach(() => {
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  window.localStorage.clear()
  window.sessionStorage.clear()
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    value: 1280,
  })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(() => {
  cleanup()
  client.clear()
  api.defaults.adapter = originalAdapter
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  window.localStorage.clear()
  window.sessionStorage.clear()
  if (originalInnerWidth) {
    Object.defineProperty(window, 'innerWidth', originalInnerWidth)
  }
})

function AssistantPage(props: { withHeader?: boolean }) {
  const [otherHeader, setOtherHeader] = useState(false)
  return (
    <AssistantLauncherProvider>
      {props.withHeader && (
        <header
          aria-label='App header'
          key={otherHeader ? 'home' : 'workspace'}
        >
          <AssistantHeaderSlot />
        </header>
      )}
      <button type='button' onClick={() => setOtherHeader(true)}>
        Background action
      </button>
    </AssistantLauncherProvider>
  )
}

async function renderLauncher(
  status: Record<string, unknown>,
  withHeader = false
) {
  client.setQueryData(STATUS_QUERY_KEY, status)
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => <AssistantPage withHeader={withHeader} />,
    }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
}

describe('assistant panel lifecycle', () => {
  it('keeps one inline header entry on mobile and restores focus to it when the panel closes', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 390,
    })
    useAuthStore.getState().auth.setUser({ id: 1, username: 'alice', role: 1 })
    const user = userEvent.setup()
    await renderLauncher({ assistant_enabled: true }, true)

    const header = screen.getByRole('banner', { name: 'App header' })
    const launcher = within(header).getByRole('button', {
      name: 'AI Assistant',
    })
    expect(screen.getAllByRole('button', { name: 'AI Assistant' })).toEqual([
      launcher,
    ])
    expect(launcher).not.toHaveClass('fixed')
    expect(launcher).toHaveAttribute('aria-expanded', 'false')

    launcher.focus()
    await user.keyboard('{Enter}')
    const panel = await screen.findByRole('dialog', { name: 'AI Assistant' })
    expect(header).not.toContainElement(panel)
    expect(launcher).toHaveAttribute('aria-expanded', 'true')

    await user.click(within(panel).getByRole('button', { name: 'Close panel' }))
    expect(panel).not.toBeInTheDocument()
    expect(launcher).toHaveAttribute('aria-expanded', 'false')
    expect(launcher).toHaveFocus()
  })

  it('preserves the open desktop conversation when the header is replaced', async () => {
    useAuthStore.getState().auth.setUser({ id: 1, username: 'alice', role: 1 })
    const user = userEvent.setup()
    await renderLauncher({ assistant_enabled: true }, true)
    const launcher = screen.getByRole('button', { name: 'AI Assistant' })
    await user.click(launcher)
    const composer = await screen.findByRole('textbox', {
      name: 'Ask the assistant',
    })
    await user.type(composer, 'Where are my generated tracks?')

    await user.click(screen.getByRole('button', { name: 'Background action' }))

    const header = screen.getByRole('banner', { name: 'App header' })
    const nextLauncher = within(header).getByRole('button', {
      name: 'AI Assistant',
    })
    expect(launcher).not.toBeInTheDocument()
    expect(nextLauncher).toHaveAttribute('aria-expanded', 'true')
    expect(composer).toHaveValue('Where are my generated tracks?')
    expect(composer).toBeVisible()

    await user.keyboard('{Escape}')
    expect(nextLauncher).toHaveFocus()
  })

  it('keeps the launcher below application dialogs while the open chat retains its own foreground layer', async () => {
    await renderLauncher({ assistant_enabled: true })
    const launcher = screen.getByRole('button', { name: 'AI Assistant' })
    expect(launcher).toHaveClass('z-40')
    await userEvent.click(launcher)
    const panel = await screen.findByRole(
      'complementary',
      {
        name: 'AI Assistant',
      },
      // The first open imports the real Markdown stack; allow its cold module
      // transform under concurrent suites.
      { timeout: 30000 }
    )
    expect(panel).toHaveClass('z-[75]')
  })

  it.each([{}, { assistant_enabled: false }, { assistant_enabled: 'true' }])(
    'hides the entry unless the feature flag is exactly true: %j',
    async (status) => {
      await renderLauncher(status)
      expect(
        screen.queryByRole('button', { name: 'AI Assistant' })
      ).not.toBeInTheDocument()
    }
  )

  it('shows a sign-in invitation for a guest without a composer or assistant requests', async () => {
    const adapter = vi.fn(async () => {
      throw new Error('Opening a guest panel must not send an API request')
    })
    api.defaults.adapter = adapter
    const openXHR = vi.spyOn(XMLHttpRequest.prototype, 'open')
    await renderLauncher({ assistant_enabled: true }, true)

    const launcher = screen.getByRole('button', { name: 'AI Assistant' })
    expect(
      screen.getByRole('banner', { name: 'App header' })
    ).not.toContainElement(launcher)
    expect(launcher).toHaveClass('fixed')
    await userEvent.click(launcher)
    // The first open imports the real Markdown stack. Allow its cold module
    // transform under concurrent suites without changing the UI contract.
    const panel = await screen.findByRole(
      'complementary',
      {
        name: 'AI Assistant',
      },
      { timeout: 15000 }
    )
    expect(panel).toHaveTextContent('Sign in to chat')
    expect(screen.getByRole('button', { name: 'Sign in' })).toHaveAttribute(
      'href',
      expect.stringContaining('/sign-in')
    )
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Send message' })
    ).not.toBeInTheDocument()
    expect(adapter).not.toHaveBeenCalled()
    expect(openXHR).not.toHaveBeenCalled()
  })

  it('offers starter questions that fill the composer without showing a daily quota', async () => {
    useAuthStore.getState().auth.setUser({ id: 1, username: 'alice', role: 1 })
    await renderLauncher({ assistant_enabled: true, assistant_daily_limit: 0 })
    await userEvent.click(screen.getByRole('button', { name: 'AI Assistant' }))

    const composer = await screen.findByRole('textbox', {
      name: 'Ask the assistant',
    })
    expect(
      screen.queryByText("Today's remaining questions")
    ).not.toBeInTheDocument()

    const starter = await screen.findByRole('button', {
      name: 'Why do I keep getting 429?',
    })
    await userEvent.click(starter)
    expect(composer).toHaveValue('Why do I keep getting 429?')
    await waitFor(() => expect(composer).toHaveFocus())
  })

  it('focuses the signed-in composer and returns focus to the entry when Escape closes the panel', async () => {
    useAuthStore.getState().auth.setUser({ id: 1, username: 'alice', role: 1 })
    const user = userEvent.setup()
    await renderLauncher({ assistant_enabled: true, assistant_daily_limit: 20 })
    const launcher = screen.getByRole('button', { name: 'AI Assistant' })

    await user.click(launcher)
    const composer = await screen.findByRole('textbox', {
      name: 'Ask the assistant',
    })
    await waitFor(() => expect(composer).toHaveFocus())
    expect(launcher).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()

    await user.keyboard('{Escape}')
    expect(
      screen.queryByRole('complementary', { name: 'AI Assistant' })
    ).not.toBeInTheDocument()
    expect(launcher).toHaveAttribute('aria-expanded', 'false')
    expect(launcher).toHaveFocus()
  })

  it('uses a full-screen mobile panel with a working close button', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 390,
    })
    useAuthStore.getState().auth.setUser({ id: 1, username: 'alice', role: 1 })
    await renderLauncher({ assistant_enabled: true })
    const launcher = screen.getByRole('button', { name: 'AI Assistant' })
    await userEvent.click(launcher)

    const panel = await screen.findByRole('dialog', { name: 'AI Assistant' })
    expect(panel).toHaveClass('fixed', 'inset-0')
    expect(
      screen.getByRole('textbox', { name: 'Ask the assistant' })
    ).toBeVisible()
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Close panel' }))
    expect(
      screen.queryByRole('dialog', { name: 'AI Assistant' })
    ).not.toBeInTheDocument()
    expect(launcher).toHaveFocus()
  })

  it('sizes the mobile sheet to the visible viewport so the composer clears the keyboard', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 390,
    })
    const original = Object.getOwnPropertyDescriptor(window, 'visualViewport')
    const target = new EventTarget()
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        height: 420,
        offsetTop: 30,
        addEventListener: target.addEventListener.bind(target),
        removeEventListener: target.removeEventListener.bind(target),
      },
    })
    try {
      useAuthStore
        .getState()
        .auth.setUser({ id: 1, username: 'alice', role: 1 })
      await renderLauncher({ assistant_enabled: true })
      await userEvent.click(
        screen.getByRole('button', { name: 'AI Assistant' })
      )
      const panel = await screen.findByRole('dialog', { name: 'AI Assistant' })
      await waitFor(() =>
        expect(panel).toHaveStyle({ height: '420px', top: '30px' })
      )
      expect(
        screen.getByRole('textbox', { name: 'Ask the assistant' })
      ).toBeVisible()
    } finally {
      if (original) {
        Object.defineProperty(window, 'visualViewport', original)
      } else {
        Reflect.deleteProperty(window, 'visualViewport')
      }
    }
  })

  it('invites a screenshot on an empty mobile chat', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 390,
    })
    useAuthStore.getState().auth.setUser({ id: 1, username: 'alice', role: 1 })
    await renderLauncher({ assistant_enabled: true })
    await userEvent.click(screen.getByRole('button', { name: 'AI Assistant' }))
    await screen.findByRole('dialog', { name: 'AI Assistant' })
    expect(
      screen.getByText('Stuck on a page or an error? Send me a screenshot.', {
        exact: false,
      })
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Attach screenshot' })
    ).toBeEnabled()
  })

  it('keeps keyboard focus inside the mobile dialog instead of the background page', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 390,
    })
    useAuthStore.getState().auth.setUser({ id: 1, username: 'alice', role: 1 })
    const user = userEvent.setup()
    await renderLauncher({ assistant_enabled: true })
    const background = screen.getByRole('button', { name: 'Background action' })
    await user.click(screen.getByRole('button', { name: 'AI Assistant' }))
    const panel = await screen.findByRole('dialog', { name: 'AI Assistant' })

    for (let step = 0; step < 8; step += 1) {
      await user.tab()
      expect(panel).toContainElement(document.activeElement as HTMLElement)
      expect(background).not.toHaveFocus()
    }
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'AI Assistant' })).toHaveFocus()
  })

  it('unmounts an open panel as soon as a status refresh disables the feature', async () => {
    useAuthStore.getState().auth.setUser({ id: 1, username: 'alice', role: 1 })
    await renderLauncher({ assistant_enabled: true })
    await userEvent.click(screen.getByRole('button', { name: 'AI Assistant' }))
    expect(
      await screen.findByRole('textbox', { name: 'Ask the assistant' })
    ).toBeVisible()

    act(() => {
      client.setQueryData(STATUS_QUERY_KEY, { assistant_enabled: false })
    })
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'AI Assistant' })
      ).not.toBeInTheDocument()
    )
    expect(
      screen.queryByRole('textbox', { name: 'Ask the assistant' })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('complementary', { name: 'AI Assistant' })
    ).not.toBeInTheDocument()
  })

  it('drags the entry out of the way without opening the panel, and remembers where it was dropped', async () => {
    await renderLauncher({ assistant_enabled: true })
    const launcher = screen.getByRole('button', { name: 'AI Assistant' })
    expect(launcher).toHaveStyle({
      transform: `translate3d(${window.innerWidth - 48 - 24}px, ${window.innerHeight - 48 - 24}px, 0)`,
    })

    fireEvent.pointerDown(launcher, {
      button: 0,
      pointerId: 1,
      clientX: 1200,
      clientY: 700,
    })
    fireEvent.pointerMove(launcher, {
      pointerId: 1,
      clientX: 400,
      clientY: 300,
    })
    fireEvent.pointerUp(launcher, { pointerId: 1, clientX: 400, clientY: 300 })

    // The pointer grabbed the icon 4px inside its edge, so the drop point is
    // offset by that much.
    expect(launcher).toHaveStyle({ transform: 'translate3d(408px, 296px, 0)' })
    expect(
      JSON.parse(
        window.localStorage.getItem('floating-window:assistant-launcher') ??
          '{}'
      )
    ).toEqual({ x: 408, y: 296 })
    // Releasing after a drag must not count as clicking the entry.
    expect(
      screen.queryByRole('complementary', { name: 'AI Assistant' })
    ).not.toBeInTheDocument()

    // A plain click still opens the panel.
    await userEvent.click(launcher)
    expect(
      await screen.findByRole(
        'complementary',
        { name: 'AI Assistant' },
        { timeout: 30000 }
      )
    ).toBeVisible()
  })

  it('clamps a stored entry position back inside the viewport when the window shrinks', async () => {
    window.localStorage.setItem(
      'floating-window:assistant-launcher',
      JSON.stringify({ x: 5000, y: 5000 })
    )
    await renderLauncher({ assistant_enabled: true })
    const launcher = screen.getByRole('button', { name: 'AI Assistant' })
    expect(launcher).toHaveStyle({
      transform: `translate3d(${window.innerWidth - 48 - 8}px, ${window.innerHeight - 48 - 8}px, 0)`,
    })
  })
})
