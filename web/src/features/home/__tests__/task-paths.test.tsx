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
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { STATUS_QUERY_KEY } from '@/lib/status-query'
import { useAuthStore } from '@/stores/auth-store'
import { useSystemConfigStore } from '@/stores/system-config-store'

import { Home } from '..'

let client: QueryClient
beforeEach(() => {
  window.localStorage.clear()
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  useSystemConfigStore.setState(useSystemConfigStore.getInitialState(), true)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(STATUS_QUERY_KEY, {
    system_name: 'Test site',
    assistant_enabled: false,
  })
  vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url === '/api/home_page_content') {
      return { data: { success: true, data: '' } }
    }
    if (url === '/api/status') {
      return { data: { success: true, data: { system_name: 'Test site' } } }
    }
    throw new Error(`Unexpected home request: ${url}`)
  })
})
afterEach(() => {
  cleanup()
  client.clear()
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  useSystemConfigStore.setState(useSystemConfigStore.getInitialState(), true)
  window.localStorage.clear()
})
async function renderHome() {
  const router = createRouter({
    routeTree: createRootRoute({ component: Home }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
}

describe('home task entry paths', () => {
  it('gives guests three clear task choices with a first step and the correct navigation type', async () => {
    await renderHome()
    const tasks = await screen.findByRole('region', {
      name: 'Choose what you want to do',
    })
    expect(
      within(tasks).getByRole('heading', { name: 'Generate an image' })
    ).toBeVisible()
    expect(
      within(tasks).getByRole('heading', { name: 'Generate speech' })
    ).toBeVisible()
    expect(
      within(tasks).getByRole('heading', { name: 'Connect a client' })
    ).toBeVisible()
    expect(
      within(tasks).getByText(
        'Describe an image, then follow the studio steps.'
      )
    ).toBeVisible()
    expect(
      within(tasks).getByText(
        'Choose a voice, enter your text, and generate an audio clip.'
      )
    ).toBeVisible()
    expect(
      within(tasks).getByText(
        'Read your client’s setup guide, then create a key for the matching group.'
      )
    ).toBeVisible()

    const image = within(tasks).getByRole('button', {
      name: 'Open image studio',
    })
    expect(image.tagName).toBe('A')
    expect(image).toHaveAttribute('href', '/studio/')
    const voices = within(tasks).getByRole('button', {
      name: 'Recommended voices',
    })
    expect(voices.tagName).toBe('A')
    expect(voices).toHaveAttribute('href', '/docs/#audio-rp-voices')
    const docs = within(tasks).getByRole('button', {
      name: 'View client setup',
    })
    expect(docs.tagName).toBe('A')
    expect(docs).toHaveAttribute('href', '/docs/')
    expect(
      within(tasks).getByRole('button', { name: 'Open voice studio' })
    ).toHaveAttribute('href', '/sign-in?redirect=%2Fvoice-studio')
    expect(
      within(tasks).getByRole('button', { name: 'Create API Key' })
    ).toHaveAttribute('href', '/sign-in?redirect=%2Fkeys')
  })

  it('takes signed-in users directly to their selected workspace', async () => {
    useAuthStore
      .getState()
      .auth.setUser({ id: 7, username: 'local-fixture', role: 1 })
    await renderHome()
    const tasks = await screen.findByRole('region', {
      name: 'Choose what you want to do',
    })
    expect(
      within(tasks).getByRole('button', { name: 'Open voice studio' })
    ).toHaveAttribute('href', '/voice-studio')
    expect(
      within(tasks).getByRole('button', { name: 'Create API Key' })
    ).toHaveAttribute('href', '/keys')
  })

  it('keeps examples after the task choices without presenting static metrics as live service evidence', async () => {
    await renderHome()
    const tasks = await screen.findByRole('region', {
      name: 'Choose what you want to do',
    })
    const example = screen.getByRole('region', {
      name: 'Connect using the protocol your client supports',
    })
    expect(
      tasks.compareDocumentPosition(example) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      within(example).getByText('Protocol example — no live request is sent.')
    ).toBeVisible()
    expect(screen.queryByText('200 ok')).not.toBeInTheDocument()
    expect(
      screen.queryByText('upstream services integrated')
    ).not.toBeInTheDocument()
    expect(screen.queryByText('compatible API routes')).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'New API' })).toHaveAttribute(
      'href',
      'https://github.com/QuantumNous/new-api'
    )
  })

  it('lets a keyboard user focus each task action', async () => {
    await renderHome()
    const tasks = await screen.findByRole('region', {
      name: 'Choose what you want to do',
    })
    const image = within(tasks).getByRole('button', {
      name: 'Open image studio',
    })
    image.focus()
    expect(image).toHaveFocus()
    await userEvent.tab()
    expect(tasks).toContainElement(document.activeElement as HTMLElement)
    expect(document.activeElement).toHaveAccessibleName('Open voice studio')
  })
})
