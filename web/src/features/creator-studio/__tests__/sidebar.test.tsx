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
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { SidebarProvider } from '@/components/ui/sidebar'
import { STATUS_QUERY_KEY } from '@/lib/status-query'

import { CreatorSidebar } from '../sidebar'

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function renderSidebar(
  path: string,
  status: Record<string, unknown> = {},
  workspace = false
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  queryClient.setQueryData(STATUS_QUERY_KEY, status)
  const root = createRootRoute({
    component: () => (
      <SidebarProvider>
        <CreatorSidebar workspace={workspace} />
      </SidebarProvider>
    ),
  })
  const voice = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio',
    validateSearch: (search) => search,
  })
  const usageLogs = createRoute({
    getParentRoute: () => root,
    path: '/usage-logs/$section',
  })
  const router = createRouter({
    routeTree: root.addChildren([voice, usageLogs]),
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  await router.load()
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  return router
}

test('selects speech on a link without a tool and offers no image studio', async () => {
  await renderSidebar('/voice-studio')

  expect(screen.getByRole('link', { name: 'Text to speech' })).toHaveClass(
    'h-10',
    'md:h-8'
  )
  expect(screen.getByRole('link', { name: 'Text to speech' })).toHaveAttribute(
    'aria-current',
    'page'
  )
  expect(
    screen.queryByRole('link', { name: 'Image Studio' })
  ).not.toBeInTheDocument()
})

test('uses the configured documentation site for API docs', async () => {
  await renderSidebar('/', { docs_link: 'https://docs.example.test/' })

  const docs = screen.getByRole('link', { name: 'API docs' })
  expect(docs).toHaveAttribute('href', 'https://docs.example.test/')
  expect(docs).toHaveAttribute('target', '_blank')
  expect(docs).toHaveAttribute('rel', 'noopener noreferrer')
})

test('hides destinations whose modules are disabled', async () => {
  await renderSidebar('/', {
    SidebarModulesAdmin: JSON.stringify({ chat: { voice: false } }),
  })

  expect(screen.getByRole('link', { name: 'Home' })).toBeInTheDocument()
  expect(
    screen.queryByRole('link', { name: 'Text to speech' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('link', { name: 'Clone a voice' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('link', { name: 'Voice Design' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('link', { name: 'Music Studio' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('link', { name: 'Voice Agent' })
  ).not.toBeInTheDocument()
})

test('pins the direct voice creation links before other tools and marks the current page', async () => {
  await renderSidebar('/voice-studio/design', {}, true)

  const clone = screen.getByRole('link', { name: 'Clone a voice' })
  const design = screen.getByRole('link', { name: 'Voice Design' })
  const speech = screen.getByRole('link', { name: 'Text to speech' })
  expect(clone).toHaveAttribute('href', '/voice-studio/clone')
  expect(design).toHaveAttribute('href', '/voice-studio/design')
  expect(design).toHaveAttribute('aria-current', 'page')
  expect(
    screen.getByRole('link', { name: 'Create voice' })
  ).not.toHaveAttribute('aria-current')
  expect(
    clone.compareDocumentPosition(design) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
  expect(
    design.compareDocumentPosition(speech) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
})

test('opens a new voice tool and moves the active item inside the workspace', async () => {
  const router = await renderSidebar('/voice-studio?tool=works')

  expect(screen.getByRole('link', { name: 'My works' })).toHaveAttribute(
    'aria-current',
    'page'
  )
  await userEvent.click(screen.getByRole('link', { name: 'Dialogue' }))

  await waitFor(() =>
    expect(router.state.location.href).toBe('/voice-studio?tool=dialogue')
  )
  expect(screen.getByRole('link', { name: 'Dialogue' })).toHaveAttribute(
    'aria-current',
    'page'
  )
  expect(screen.getByRole('link', { name: 'My works' })).not.toHaveAttribute(
    'aria-current'
  )
})

test('links the relay account pages and keeps them active on sub-pages', async () => {
  await renderSidebar('/usage-logs/common', {}, true)

  expect(screen.getByRole('link', { name: 'Wallet' })).toHaveAttribute(
    'href',
    '/wallet'
  )
  expect(screen.getByRole('link', { name: 'API Keys' })).toHaveAttribute(
    'href',
    '/keys'
  )
  expect(screen.getByRole('link', { name: 'Usage Logs' })).toHaveAttribute(
    'aria-current',
    'page'
  )
})

test('hides account pages that admins disabled on the relay', async () => {
  await renderSidebar(
    '/',
    {
      SidebarModulesAdmin: JSON.stringify({
        personal: { topup: false },
        console: { token: false, log: false },
      }),
    },
    true
  )

  expect(screen.queryByText('Account')).not.toBeInTheDocument()
  expect(screen.queryByRole('link', { name: 'Wallet' })).not.toBeInTheDocument()
})
