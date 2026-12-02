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
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'

import { Search } from '@/components/search'
import { SearchProvider } from '@/context/search-provider'

import { CreatorCommandMenu } from '../command-menu'

const destinations = [
  {
    id: 'pinned',
    label: 'Pinned',
    links: [
      { label: 'Text to speech', href: '/voice-studio?tool=single' },
      { label: 'Sound effects', href: '/voice-studio?tool=sfx' },
    ],
  },
  {
    id: 'apps',
    label: 'Apps',
    links: [
      { label: 'Image Studio', href: '/studio/', external: true },
      { label: 'Developer', href: 'https://11lab.cn/', external: true },
    ],
  },
] as const

async function renderCreatorSearch() {
  const root = createRootRoute({
    component: () => (
      <SearchProvider>
        <Search />
        <CreatorCommandMenu groups={destinations} />
        <Outlet />
      </SearchProvider>
    ),
  })
  const voice = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio',
    validateSearch: (search) => ({
      tool: typeof search.tool === 'string' ? search.tool : 'single',
    }),
  })
  const router = createRouter({
    routeTree: root.addChildren([voice]),
    history: createMemoryHistory({
      initialEntries: ['/voice-studio?tool=single'],
    }),
  })
  await router.load()
  render(<RouterProvider router={router} />)
  return router
}

test('searches Creator destinations and opens the selected voice tool with its query intact', async () => {
  const router = await renderCreatorSearch()
  const user = userEvent.setup()
  await user.keyboard('{Control>}k{/Control}')
  const search = await screen.findByRole('combobox', { name: 'Search' })
  await waitFor(() => expect(search).toHaveFocus())
  await user.type(search, 'sound effects')

  expect(screen.getByRole('option', { name: 'Sound effects' })).toBeVisible()
  expect(screen.queryByRole('option', { name: 'Text to speech' })).toBeNull()
  await user.keyboard('{Enter}')

  await waitFor(() => {
    expect(router.state.location.href).toBe('/voice-studio?tool=sfx')
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

test('shows the empty state and restores focus when dismissed with Escape', async () => {
  await renderCreatorSearch()
  const user = userEvent.setup()
  const trigger = screen.getByRole('button', { name: 'Search' })
  await user.click(trigger)
  const search = await screen.findByRole('combobox', { name: 'Search' })
  await user.type(search, 'no matching destination')

  expect(screen.getByText('No results found.')).toBeVisible()
  await user.keyboard('{Escape}')
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(trigger).toHaveFocus()
  })
})

test.each([
  ['Image Studio', '/studio/'],
  ['Developer', 'https://11lab.cn/'],
])('opens %s as a document navigation', async (label, href) => {
  const router = await renderCreatorSearch()
  const user = userEvent.setup()
  const location = window.location
  const navigateDocument = vi.fn()
  const locationOverride = vi.spyOn(window, 'location', 'get').mockReturnValue({
    ...location,
    get href() {
      return location.href
    },
    set href(nextHref: string) {
      navigateDocument(nextHref)
    },
  })

  try {
    await user.click(screen.getByRole('button', { name: 'Search' }))
    await user.click(await screen.findByRole('option', { name: label }))

    expect(navigateDocument).toHaveBeenCalledWith(href)
    expect(router.state.location.href).toBe('/voice-studio?tool=single')
  } finally {
    locationOverride.mockRestore()
  }
})
