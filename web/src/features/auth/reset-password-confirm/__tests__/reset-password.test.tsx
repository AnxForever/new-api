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
import { generateKeyPairSync, privateDecrypt, webcrypto } from 'node:crypto'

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

import { ForgotPassword } from '@/features/auth/forgot-password'
import { SignIn } from '@/features/auth/sign-in'
import { api } from '@/lib/api'
import { STATUS_QUERY_KEY } from '@/lib/status-query'
import { useAuthStore } from '@/stores/auth-store'
import { useSystemConfigStore } from '@/stores/system-config-store'

import { ResetPasswordConfirm } from '..'

const originalAdapter = api.defaults.adapter
const email = 'owner+test@example.com'
const fragment =
  '/user/reset#email=owner%2Btest%40example.com&token=fragment-token'
const legacy = '/reset?email=owner+test@example.com&token=legacy-token'
let client: QueryClient
let recorded: { url: string; body: Record<string, string> }[]
let resetResponse: Record<string, unknown>
let encryptionPublicKey: string | undefined

beforeEach(() => {
  useAuthStore.getState().auth.reset('complete')
  useSystemConfigStore.setState(useSystemConfigStore.getInitialState(), true)
  window.localStorage.clear()
  recorded = []
  resetResponse = { success: true, message: '' }
  encryptionPublicKey = undefined
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const status = {
    password_login_enabled: true,
    password_login_encryption_enabled: false,
  }
  client.setQueryData(STATUS_QUERY_KEY, status)
  api.defaults.adapter = async (config) => {
    let response
    if (config.url === '/api/user/reset') {
      recorded.push({ url: config.url, body: JSON.parse(config.data) })
      response = resetResponse
    } else if (config.url === '/api/status') {
      response = {
        success: true,
        data: {
          ...status,
          password_login_encryption_enabled: Boolean(encryptionPublicKey),
        },
      }
    } else if (config.url === '/api/reset_password') {
      response = { success: true, message: '' }
    } else if (
      config.url === '/api/user/login/encryption-key' &&
      encryptionPublicKey
    ) {
      response = {
        success: true,
        data: { kid: 'test-recovery', public_key: encryptionPublicKey },
      }
    } else {
      throw new Error(`Unexpected authentication request: ${config.url}`)
    }
    return {
      data: response,
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    }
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
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function renderReset(href: string) {
  const root = createRootRoute({ component: Outlet })
  const auth = createRoute({
    getParentRoute: () => root,
    id: '(auth)',
    component: Outlet,
  })
  const resetRoutes = (['/reset', '/user/reset'] as const).map((path) =>
    createRoute({
      getParentRoute: () => auth,
      path,
      component: ResetPasswordConfirm,
    })
  )
  const signIn = createRoute({
    getParentRoute: () => auth,
    path: '/sign-in',
    component: SignIn,
    validateSearch: z.object({ redirect: z.string().optional() }),
  })
  const forgot = createRoute({
    getParentRoute: () => auth,
    path: '/forgot-password',
    component: ForgotPassword,
  })
  const history = createMemoryHistory({ initialEntries: [href] })
  const router = createRouter({
    routeTree: root.addChildren([
      auth.addChildren([...resetRoutes, signIn, forgot]),
    ]),
    history,
  })
  await router.load()
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  return { router, history }
}

it('scrubs the fragment and confirms the exact pasted Unicode password before returning to sign-in', async () => {
  const { history, router } = await renderReset(fragment)
  const user = userEvent.setup()
  const password = `${'🙂'.repeat(124)} A! `
  const input = await screen.findByLabelText('New password', { exact: true })
  const confirmation = screen.getByLabelText('Confirm password', {
    exact: true,
  })
  await waitFor(() => expect(history.location.href).toBe('/user/reset'))
  expect(input).toHaveAttribute('autocomplete', 'new-password')
  expect(confirmation).toHaveAttribute('autocomplete', 'new-password')
  await user.click(input)
  await user.paste(password)
  await user.click(confirmation)
  await user.paste(password)
  await user.click(screen.getByRole('button', { name: 'Reset password' }))

  expect(await screen.findByLabelText('Username or Email')).toHaveValue(email)
  expect(recorded).toEqual([
    {
      url: '/api/user/reset',
      body: { email, token: 'fragment-token', password },
    },
  ])
  expect(router.state.location.href).toBe('/sign-in')
  expect(JSON.stringify(history.location.state)).not.toContain('fragment-token')
  expect(useAuthStore.getState().auth.user).toBeNull()
})

it('stays on the form and offers a fresh link after an expired legacy reset request', async () => {
  resetResponse = {
    success: false,
    message: 'Password reset link is invalid or has expired',
    message_key: 'Password reset link is invalid or has expired',
  }
  const { history } = await renderReset(legacy)
  const user = userEvent.setup()
  const password = 'Example recovery phrase 42!'
  await user.type(
    await screen.findByLabelText('New password', { exact: true }),
    password
  )
  await user.type(
    screen.getByLabelText('Confirm password', { exact: true }),
    password
  )
  await user.click(screen.getByRole('button', { name: 'Reset password' }))

  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Password reset link is invalid or has expired'
  )
  expect(
    screen.getByRole('link', { name: 'Request a new reset link' })
  ).toHaveAttribute('href', '/forgot-password')
  expect(history.location.href).toBe('/reset')
  expect(recorded[0]?.body).toEqual({ email, token: 'legacy-token', password })
})

it('does not send a reset request when the password confirmation differs', async () => {
  await renderReset(fragment)
  const user = userEvent.setup()
  await user.type(
    await screen.findByLabelText('New password', { exact: true }),
    'Example recovery phrase 42!'
  )
  await user.type(
    screen.getByLabelText('Confirm password', { exact: true }),
    'Another recovery phrase 42!'
  )
  await user.click(screen.getByRole('button', { name: 'Reset password' }))

  expect(await screen.findByText("Passwords don't match.")).toBeVisible()
  expect(recorded).toHaveLength(0)
})

it('uses the fresh encryption policy and sends encrypted fields without the plaintext password', async () => {
  vi.stubGlobal('crypto', webcrypto)
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  })
  encryptionPublicKey = publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString()
  await renderReset(fragment)
  const user = userEvent.setup()
  const password = 'Example recovery phrase 42!'
  await user.type(
    await screen.findByLabelText('New password', { exact: true }),
    password
  )
  await user.type(
    screen.getByLabelText('Confirm password', { exact: true }),
    password
  )
  await user.click(screen.getByRole('button', { name: 'Reset password' }))

  expect(await screen.findByLabelText('Username or Email')).toHaveValue(email)
  expect(recorded[0]?.body).toEqual({
    email,
    token: 'fragment-token',
    encryption_key_id: 'test-recovery',
    password_encrypted: expect.any(String),
  })
  const decrypted = privateDecrypt(
    { key: privateKey, oaepHash: 'sha256' },
    Buffer.from(recorded[0].body.password_encrypted, 'base64')
  )
  expect(decrypted.toString('utf8')).toBe(password)
})

it('shows generic delivery guidance after a reset-email request and retains the address for retry', async () => {
  await renderReset('/forgot-password')
  const user = userEvent.setup()
  const field = await screen.findByLabelText('Email')
  await user.type(field, email)
  await user.click(screen.getByRole('button', { name: 'Send reset email' }))

  expect(await screen.findByRole('status')).toHaveTextContent(
    'If the email is registered, we will send a reset link. Check your inbox and spam folder.'
  )
  expect(field).toHaveValue(email)
  expect(screen.getByRole('button', { name: /^Resend/ })).toBeDisabled()
})
