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
  RouterProvider,
} from '@tanstack/react-router'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, test, vi } from 'vitest'

import { Route } from '@/routes/_authenticated/voice-studio/create'

const officialState = vi.hoisted(() => ({ isFish: false }))

vi.mock('@/features/playground/hooks/use-official-voice-capabilities', () => ({
  useOfficialVoiceCapabilities: () => ({
    isFish: officialState.isFish,
    supports: () => true,
    loading: false,
    refetch: vi.fn(),
  }),
}))

vi.mock('@/features/creator-studio/use-creator-navigation', () => ({
  useCreatorDestinationEnabled: () => () => true,
}))

beforeEach(() => {
  officialState.isFish = false
})

test('offers clone, design, and remix as distinct links in keyboard order', async () => {
  const root = createRootRoute()
  const create = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio/create',
    component: Route.options.component,
  })
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ['/voice-studio/create'] }),
    routeTree: root.addChildren([create]),
  })
  const user = userEvent.setup()

  await router.load()
  render(<RouterProvider router={router} />)

  expect(screen.getByRole('main')).toHaveAttribute('id', 'content')
  const clone = screen.getByRole('link', { name: 'Clone a voice' })
  const design = screen.getByRole('link', { name: 'Describe a voice' })
  const remix = screen.getByRole('link', { name: 'Remix my voice' })
  expect(clone).toHaveAttribute('href', '/voice-studio/clone')
  expect(design).toHaveAttribute('href', '/voice-studio/design')
  expect(remix).toHaveAttribute('href', '/voice-studio/design?mode=remix')

  await user.tab()
  expect(clone).toHaveFocus()
  await user.tab()
  expect(design).toHaveFocus()
  await user.tab()
  expect(remix).toHaveFocus()
})

test('Fish mode keeps clone and design but hides remix', async () => {
  officialState.isFish = true
  const root = createRootRoute()
  const create = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio/create',
    component: Route.options.component,
  })
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ['/voice-studio/create'] }),
    routeTree: root.addChildren([create]),
  })

  await router.load()
  render(<RouterProvider router={router} />)

  expect(screen.getByRole('link', { name: 'Clone a voice' })).toHaveAttribute(
    'href',
    '/voice-studio/clone'
  )
  expect(
    screen.getByRole('link', { name: 'Describe a voice' })
  ).toHaveAttribute('href', '/voice-studio/design')
  expect(
    screen.queryByRole('link', { name: 'Remix my voice' })
  ).not.toBeInTheDocument()
})
