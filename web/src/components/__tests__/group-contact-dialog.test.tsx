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
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { GroupContactDialog } from '../group-contact-dialog'

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined)
  window.localStorage.clear()
  window.sessionStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  window.localStorage.clear()
  window.sessionStorage.clear()
})

async function renderDialog(path: string) {
  const root = createRootRoute({
    component: () => (
      <>
        <Outlet />
        <GroupContactDialog />
      </>
    ),
  })
  const auth = createRoute({ getParentRoute: () => root, id: '(auth)' })
  const reset = createRoute({
    getParentRoute: () => auth,
    path: '/user/reset',
    component: () => <h1>Reset password</h1>,
  })
  const home = createRoute({
    getParentRoute: () => root,
    path: '/',
    component: () => <h1>Home</h1>,
  })
  const router = createRouter({
    routeTree: root.addChildren([home, auth.addChildren([reset])]),
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  await router.load()
  render(<RouterProvider router={router} />)
  return router
}

test('keeps the recovery page usable and opens the prompt after leaving authentication', async () => {
  const router = await renderDialog('/user/reset')

  await act(async () => vi.advanceTimersByTimeAsync(1500))
  expect(screen.getByRole('heading', { name: 'Reset password' })).toBeVisible()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

  await act(async () => router.navigate({ to: '/' }))
  await act(async () => vi.advanceTimersByTimeAsync(1500))
  expect(
    screen.getByRole('dialog', { name: 'Join our QQ group' })
  ).toBeVisible()
})
