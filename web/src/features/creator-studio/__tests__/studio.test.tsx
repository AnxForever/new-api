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

import * as voiceApi from '@/features/playground/api'
import * as voiceJobApi from '@/features/voice-tools/api'

import { CreatorStudioWorkspace } from '../studio'

const museumClip = {
  id: 'museum',
  text: 'Welcome to the museum.',
  model: 'eleven-v4',
  voice_id: 'narrator',
  voice_name: 'Narrator',
  segment_index: 0,
  segment_total: 0,
  size_bytes: 1024,
  created_at: 1_700_000_000,
}

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined)
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  vi.spyOn(voiceApi, 'listVoiceGenerations').mockResolvedValue([])
  vi.spyOn(voiceJobApi, 'listUserVoiceJobs').mockResolvedValue({
    tasks: [],
    has_more: false,
    total: 0,
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function renderStudio() {
  const root = createRootRoute()
  const studio = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio/studio',
    component: CreatorStudioWorkspace,
  })
  const voice = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio',
    validateSearch: (search) => search,
    component: () => <h1>Speech editor</h1>,
  })
  const router = createRouter({
    routeTree: root.addChildren([studio, voice]),
    history: createMemoryHistory({ initialEntries: ['/voice-studio/studio'] }),
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  await router.load()
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  return router
}

test('opens the speech editor with the submitted studio draft', async () => {
  const router = await renderStudio()
  const user = userEvent.setup()
  const draft = screen.getByRole('textbox', { name: 'Text to speech' })
  const open = screen.getByRole('button', { name: 'Edit in speech editor' })

  await user.type(draft, '   ')
  expect(open).toBeDisabled()

  await user.clear(draft)
  await user.type(draft, 'Welcome to the audio guide.')
  await user.click(open)

  expect(
    await screen.findByRole('heading', { name: 'Speech editor' })
  ).toBeVisible()
  expect(router.state.location.href).toBe('/voice-studio?tool=single')
  expect(router.state.location.state.creatorSpeechDraft).toBe(
    'Welcome to the audio guide.'
  )
})

test('search filters the account’s recent generations', async () => {
  vi.mocked(voiceApi.listVoiceGenerations).mockResolvedValue([
    museumClip,
    { ...museumClip, id: 'exhibit', text: 'This is the first exhibit.' },
  ])
  await renderStudio()
  const user = userEvent.setup()
  const search = screen.getByRole('searchbox', { name: 'Search' })

  expect(await screen.findByText(museumClip.text)).toBeVisible()
  expect(screen.getByText('This is the first exhibit.')).toBeVisible()
  await user.type(search, 'museum')

  expect(screen.getByText(museumClip.text)).toBeVisible()
  expect(
    screen.queryByText('This is the first exhibit.')
  ).not.toBeInTheDocument()

  await user.clear(search)
  await user.type(search, 'planetarium')
  expect(screen.getByText('No results found.')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Clear search' }))

  expect(screen.getByText(museumClip.text)).toBeVisible()
  expect(screen.getByText('This is the first exhibit.')).toBeVisible()
  expect(search).toHaveValue('')
  expect(search).toHaveFocus()
})

test('keeps loaded clips visible when job history fails and retries that history', async () => {
  vi.mocked(voiceApi.listVoiceGenerations).mockResolvedValue([museumClip])
  const listJobs = vi.mocked(voiceJobApi.listUserVoiceJobs)
  listJobs.mockRejectedValueOnce(new Error('Job history unavailable'))
  await renderStudio()
  const user = userEvent.setup()
  const history = within(
    screen.getByRole('region', { name: 'Recent generations' })
  )

  const failure = await history.findByRole('alert')
  expect(failure).toHaveTextContent('Oops! Something went wrong')
  expect(history.getByText(museumClip.text)).toBeVisible()
  await user.click(history.getByRole('button', { name: 'Retry' }))

  await waitFor(() =>
    expect(history.queryByRole('alert')).not.toBeInTheDocument()
  )
  expect(listJobs).toHaveBeenCalledTimes(2)
  expect(voiceApi.listVoiceGenerations).toHaveBeenCalledTimes(1)
  expect(history.getByText(museumClip.text)).toBeVisible()
})

test('moves focus to the adjacent tool with ArrowRight and opens it with Enter', async () => {
  const router = await renderStudio()
  const user = userEvent.setup()
  screen.getByRole('link', { name: 'Speech to text' }).focus()
  expect(screen.getByRole('link', { name: 'Speech to text' })).toHaveClass(
    'focus-visible:outline-solid',
    'focus-visible:outline-offset-4'
  )

  await user.keyboard('{ArrowRight}')
  expect(screen.getByRole('link', { name: 'AI dubbing' })).toHaveFocus()
  await user.keyboard('{Enter}')

  await screen.findByRole('heading', { name: 'Speech editor' })
  expect(router.state.location.href).toBe('/voice-studio?tool=dubbing')
})
