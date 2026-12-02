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
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { SidebarProvider } from '@/components/ui/sidebar'
import { SearchProvider } from '@/context/search-provider'
import { STATUS_QUERY_KEY } from '@/lib/status-query'

import { CreatorHeader } from '../header'

const getAnimations = Object.getOwnPropertyDescriptor(
  Element.prototype,
  'getAnimations'
)

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined)
  Object.defineProperty(Element.prototype, 'getAnimations', {
    configurable: true,
    value: () => [],
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  if (getAnimations) {
    Object.defineProperty(Element.prototype, 'getAnimations', getAnimations)
  } else {
    Reflect.deleteProperty(Element.prototype, 'getAnimations')
  }
})

async function renderHeader(
  status: Record<string, unknown> = {},
  balance?: number
) {
  const queryClient = new QueryClient()
  queryClient.setQueryData(STATUS_QUERY_KEY, status)
  if (balance !== undefined) {
    queryClient.setQueryData(['creator-studio', 'balance'], balance)
  }
  queryClient.setQueryData(['notice'], {
    success: true,
    data: 'Scheduled platform maintenance',
  })

  const root = createRootRoute({
    component: () => (
      <SearchProvider>
        <SidebarProvider>
          <CreatorHeader title='Text to speech' />
        </SidebarProvider>
      </SearchProvider>
    ),
  })
  const voice = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio',
    validateSearch: (search) => search,
  })
  const router = createRouter({
    routeTree: root.addChildren([voice]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  return router
}

test('keeps the workspace title and a configured docs link in a fixed-height header', async () => {
  await renderHeader({ docs_link: 'https://11lab.cn/docs/' })

  const header = screen.getByRole('banner')
  expect(header).toHaveClass('h-12', 'md:h-[50px]', 'shrink-0')
  expect(header).toHaveTextContent('Text to speech')
  expect(screen.getByRole('button', { name: 'Search...' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Search...' })).toHaveClass(
    'h-9',
    'w-9',
    'md:h-8',
    'md:w-8'
  )
  expect(screen.getByLabelText('Docs')).toHaveAttribute(
    'href',
    'https://11lab.cn/docs/'
  )
})

test('hides the files shortcut when the voice module is disabled', async () => {
  await renderHeader({
    SidebarModulesAdmin: JSON.stringify({ chat: { voice: false } }),
  })

  expect(screen.queryByLabelText('Files')).not.toBeInTheDocument()
})

test('opens generated assets as an in-app works route', async () => {
  const user = userEvent.setup()
  const router = await renderHeader()

  await user.click(screen.getByLabelText('Files'))

  await waitFor(() =>
    expect(router.state.location.href).toBe('/voice-studio?tool=works')
  )
})

test('moves secondary actions into an accessible compact menu', async () => {
  const user = userEvent.setup()
  const router = await renderHeader(
    { docs_link: 'https://11lab.cn/docs/' },
    500000
  )

  await user.click(screen.getByRole('button', { name: 'More tools' }))
  const menu = within(await screen.findByRole('menu'))

  expect(menu.getByRole('menuitem', { name: 'Docs' })).toHaveAttribute(
    'href',
    'https://11lab.cn/docs/'
  )
  const wallet = menu.getByRole('menuitem', {
    name: /Current Balance .*Top-up/,
  })
  expect(wallet).toHaveAttribute('href', '/wallet')
  expect(wallet).toHaveTextContent('1')
  expect(menu.getByRole('menuitem', { name: 'Change language' })).toBeVisible()
  await user.click(menu.getByRole('menuitem', { name: 'Files' }))

  await waitFor(() => {
    expect(router.state.location.href).toBe('/voice-studio?tool=works')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })
})

test('opens the shared notification panel with the current platform notice', async () => {
  const user = userEvent.setup()
  await renderHeader()

  await user.click(screen.getByRole('button', { name: 'Notifications' }))

  expect(
    await screen.findByText('Scheduled platform maintenance')
  ).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Close' }))
  await waitFor(() =>
    expect(
      screen.queryByText('Scheduled platform maintenance')
    ).not.toBeInTheDocument()
  )
})

test('shows the shared relay balance as a top-up link', async () => {
  await renderHeader({}, 500000)

  const chip = screen.getByLabelText(/Current Balance .*Top-up/)
  expect(chip).toHaveAttribute('href', '/wallet')
  expect(chip).toHaveTextContent('1')
})

test('hides the balance when the wallet module is disabled', async () => {
  await renderHeader(
    { SidebarModulesAdmin: JSON.stringify({ personal: { topup: false } }) },
    500000
  )

  expect(screen.queryByLabelText(/Current Balance/)).not.toBeInTheDocument()
})
