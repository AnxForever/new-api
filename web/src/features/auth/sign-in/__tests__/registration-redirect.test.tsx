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
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { api } from '@/lib/api'
import { STATUS_QUERY_KEY } from '@/lib/status-query'
import { useAuthStore, type AuthBundle } from '@/stores/auth-store'
import { useSystemConfigStore } from '@/stores/system-config-store'

import { SignIn } from '..'

const flag = vi.hoisted(() => ({ creatorStudio: false }))

vi.mock('@/lib/creator-studio', () => ({
  creatorStudioName: 'Anx Studio',
  get isCreatorStudio() {
    return flag.creatorStudio
  },
}))

const bundle: AuthBundle = {
  access_token: 'local-test-access',
  token_type: 'Bearer',
  access_expires_at: 9999999999,
  user: { id: 7, username: 'local-customer', role: 1 },
  session: {
    sid: 'local-test-session',
    current: true,
    login_method: 'password',
    ip: '',
    user_agent: '',
    created_at: 1,
    last_active_at: 1,
    expires_at: 9999999999,
  },
}
const originalAdapter = api.defaults.adapter
let client: QueryClient
beforeEach(() => {
  flag.creatorStudio = false
  useAuthStore.getState().auth.reset('complete')
  useSystemConfigStore.setState(useSystemConfigStore.getInitialState(), true)
  window.localStorage.clear()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(STATUS_QUERY_KEY, {
    register_enabled: true,
    oauth_register_enabled: false,
    password_login_enabled: true,
    password_login_encryption_enabled: false,
    passkey_login: false,
  })
  api.defaults.adapter = async (config) => {
    let data: unknown
    if (config.url === '/api/user/register') data = { success: true }
    else if (config.url?.startsWith('/api/user/login?')) {
      data = { success: true, data: bundle }
    } else if (config.url === '/api/status') data = { success: true, data: {} }
    else throw new Error(`Unexpected authentication request: ${config.url}`)
    return { data, status: 200, statusText: 'OK', headers: {}, config }
  }
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined)
})
afterEach(() => {
  cleanup()
  client.clear()
  api.defaults.adapter = originalAdapter
  useAuthStore.getState().auth.reset('idle')
  useSystemConfigStore.setState(useSystemConfigStore.getInitialState(), true)
  window.localStorage.clear()
})

async function renderRegistration(redirect: string) {
  const root = createRootRoute({ component: Outlet })
  const auth = createRoute({
    getParentRoute: () => root,
    id: '(auth)',
    component: Outlet,
  })
  const signIn = createRoute({
    getParentRoute: () => auth,
    path: '/sign-in',
    component: SignIn,
    validateSearch: z.object({ redirect: z.string().optional() }),
  })
  const destination = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio',
    component: () => <p>Voice destination</p>,
  })
  const fallback = createRoute({
    getParentRoute: () => root,
    path: '/dashboard',
    component: () => <p>Dashboard destination</p>,
  })
  const router = createRouter({
    routeTree: root.addChildren([
      auth.addChildren([signIn]),
      destination,
      fallback,
    ]),
    history: createMemoryHistory({
      initialEntries: [`/sign-in?redirect=${encodeURIComponent(redirect)}`],
    }),
  })
  await router.load()
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  return router
}

it.each([
  ['/voice-studio?from=home#start', '/voice-studio?from=home#start'],
  ['https://attacker.example/collect', '/dashboard'],
  ['//attacker.example/collect', '/dashboard'],
  ['javascript:alert(1)', '/dashboard'],
])(
  'keeps a safe destination through registration and login, rejecting %s when unsafe',
  async (redirect, expected) => {
    const router = await renderRegistration(redirect)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Sign up' }))
    await user.type(screen.getByLabelText('Username'), 'local-customer')
    await user.type(
      screen.getByLabelText('Password', { exact: true }),
      'Example Passphrase 42!'
    )
    await user.type(
      screen.getByLabelText('Confirm password', { exact: true }),
      'Example Passphrase 42!'
    )
    await user.click(screen.getByRole('button', { name: 'Create account' }))
    expect(
      await screen.findByRole('heading', { name: 'Welcome back' })
    ).toBeVisible()
    expect(useAuthStore.getState().auth.user).toBeNull()
    if (expected === '/dashboard') {
      expect(router.state.location.search).not.toHaveProperty('redirect')
    } else {
      expect(router.state.location.search).toHaveProperty('redirect', expected)
    }
    await user.type(
      screen.getByLabelText(/Username or Email/i),
      'local-customer'
    )
    await user.type(
      screen.getByLabelText('Password', { exact: true }),
      'Example Passphrase 42!'
    )
    await user.keyboard('{Enter}')
    await waitFor(() => expect(router.state.location.href).toBe(expected))
  }
)

it('keeps the account hint, registration and password recovery in the studio layout', async () => {
  flag.creatorStudio = true
  await renderRegistration('/voice-studio')
  const user = userEvent.setup()

  expect(
    await screen.findByRole('heading', { name: 'Welcome back' })
  ).toBeVisible()
  expect(
    screen.getAllByText('Use your existing 11lab.cn account to sign in.')
  ).toHaveLength(1)
  expect(screen.getByRole('tab', { name: 'Sign in' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  expect(
    screen.getByRole('link', { name: 'Forgot password?' })
  ).toHaveAttribute('href', '/forgot-password')

  await user.click(screen.getByRole('tab', { name: 'Sign up' }))
  expect(
    await screen.findByRole('heading', { name: 'Create an account' })
  ).toBeVisible()
  expect(
    screen.getByLabelText('Confirm password', { exact: true })
  ).toBeVisible()
  expect(screen.queryByRole('meter')).not.toBeInTheDocument()
  await user.type(
    screen.getByLabelText('Password', { exact: true }),
    'Example passphrase'
  )
  expect(screen.getByRole('meter', { name: 'Password strength' })).toBeVisible()
  expect(
    screen.queryByText('Use your existing 11lab.cn account to sign in.')
  ).not.toBeInTheDocument()

  await user.click(screen.getByRole('tab', { name: 'Sign in' }))
  expect(await screen.findByLabelText(/Username or Email/i)).toBeVisible()
})
