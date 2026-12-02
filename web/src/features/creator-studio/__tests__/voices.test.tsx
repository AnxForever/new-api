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
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import * as voiceApi from '@/features/playground/api'
import { OFFICIAL_VOICE_GROUP } from '@/features/playground/lib/voice/voice-model-options'

import { CreatorVoices } from '../voices'

const libraryVoice = {
  voice_id: 'narrator',
  name: 'River Narrator',
  official: true,
  preview_url: 'https://audio.example.test/narrator.mp3',
  labels: { gender: 'male', language: 'en' },
}

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined)
  vi.spyOn(voiceApi, 'getUserGroups').mockResolvedValue([
    { value: OFFICIAL_VOICE_GROUP, label: 'Official speech', ratio: 1 },
  ])
  vi.spyOn(voiceApi, 'getUserModels').mockResolvedValue([
    { value: 'eleven-v4', label: 'Eleven v4' },
  ])
  vi.spyOn(voiceApi, 'getUserVoiceLibrary').mockResolvedValue({
    voices: [libraryVoice],
    page: 0,
    has_more: false,
    source: 'default',
  })
  vi.spyOn(voiceApi, 'getUserVoices').mockResolvedValue({ voices: [] })
})

afterEach(() => vi.restoreAllMocks())

test('offers recovery when a search is empty and returns clear-search focus to the input', async () => {
  const { user } = await renderVoices()
  await screen.findByRole('group', { name: libraryVoice.name })

  const search = screen.getByRole('textbox', { name: 'Search voices...' })
  await user.type(search, 'no matching narrator')

  expect(await screen.findByText('No matching voices.')).toBeVisible()
  expect(
    screen.getByRole('button', { name: 'Clear all filters' })
  ).toBeVisible()

  await user.click(screen.getByRole('button', { name: 'Clear search' }))

  expect(search).toHaveFocus()
  expect(search).toHaveValue('')
  expect(
    await screen.findByRole('group', { name: libraryVoice.name })
  ).toBeVisible()
})

test('keeps filter choices accessible on demand and recovers a filtered empty result', async () => {
  const { user } = await renderVoices()
  await screen.findByRole('group', { name: libraryVoice.name })

  const filters = screen.getByRole('button', { name: 'Filters' })
  expect(filters).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByRole('combobox', { name: 'Gender' })).toBeNull()

  await user.click(filters)
  expect(filters).toHaveAttribute('aria-expanded', 'true')
  await user.click(screen.getByRole('combobox', { name: 'Gender' }))
  await user.click(await screen.findByRole('option', { name: 'Female' }))
  await user.click(filters)

  expect(await screen.findByText('No matching voices.')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Clear all filters' }))

  expect(
    await screen.findByRole('group', { name: libraryVoice.name })
  ).toBeVisible()
  expect(filters).toHaveAttribute('aria-expanded', 'false')
})

async function renderVoices() {
  const root = createRootRoute()
  const voices = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio/voices',
    component: CreatorVoices,
  })
  const tts = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio',
    component: () => <h1>Speech workspace</h1>,
  })
  const create = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio/create',
    component: () => <h1>Voice creation workspace</h1>,
  })
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ['/voice-studio/voices'] }),
    routeTree: root.addChildren([voices, tts, create]),
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  await router.load()
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  return { router, user: userEvent.setup() }
}

test('opens the inline catalogue and passes the selected live model and voice to speech', async () => {
  const { router, user } = await renderVoices()
  const card = await screen.findByRole('group', { name: libraryVoice.name })

  expect(screen.getByRole('heading', { name: 'Voices' })).toBeVisible()
  expect(screen.getByRole('tab', { name: 'Explore' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  expect(screen.getByRole('link', { name: 'Clone a voice' })).toHaveAttribute(
    'href',
    '/voice-studio/clone'
  )
  expect(
    screen.getByRole('link', { name: 'Describe a voice' })
  ).toHaveAttribute('href', '/voice-studio/design')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(
    within(card).getByRole('button', {
      name: `Preview voice: ${libraryVoice.name}`,
    })
  ).toBeEnabled()
  expect(voiceApi.getUserVoiceLibrary).toHaveBeenCalledWith(
    expect.objectContaining({
      model: 'eleven-v4',
      group: OFFICIAL_VOICE_GROUP,
      source: 'default',
    }),
    expect.any(AbortSignal)
  )

  await user.click(within(card).getByRole('button', { name: 'Use' }))

  expect(
    await screen.findByRole('heading', { name: 'Speech workspace' })
  ).toBeVisible()
  expect(router.state.location.state.creatorVoiceSelection).toMatchObject({
    group: OFFICIAL_VOICE_GROUP,
    model: 'eleven-v4',
    voice: { voice_id: libraryVoice.voice_id, official: true },
    owned: false,
  })
})

test('your voices omits shared catalogue entries and offers to enable stowed owned voices', async () => {
  vi.mocked(voiceApi.getUserVoices).mockResolvedValue({
    voices: [
      {
        voice_id: 'mine',
        name: 'My design',
        labels: {},
        source: 'cloned',
        status: 'done',
        official: true,
        owned_by_me: true,
      },
      {
        voice_id: 'stowed',
        name: 'Stowed design',
        labels: {},
        source: 'cloned',
        status: 'stowed',
        official: true,
        owned_by_me: true,
      },
      {
        voice_id: 'shared',
        name: 'Shared design',
        labels: {},
        source: 'cloned',
        status: 'done',
        official: true,
        owned_by_me: false,
      },
    ],
  })
  const { router, user } = await renderVoices()
  await user.click(screen.getByRole('tab', { name: 'Your voices' }))

  const mine = await screen.findByRole('group', { name: 'My design' })
  const stowed = screen.getByRole('group', { name: 'Stowed design' })
  expect(within(stowed).getByText('Stowed')).toBeVisible()
  expect(within(stowed).getByRole('button', { name: 'Enable' })).toBeEnabled()
  expect(within(stowed).queryByRole('button', { name: 'Use' })).toBeNull()
  expect(screen.queryByRole('group', { name: 'Shared design' })).toBeNull()
  expect(screen.queryByRole('group', { name: libraryVoice.name })).toBeNull()

  await user.click(within(mine).getByRole('button', { name: 'Use' }))

  expect(
    await screen.findByRole('heading', { name: 'Speech workspace' })
  ).toBeVisible()
  expect(router.state.location.state.creatorVoiceSelection).toMatchObject({
    voice: { voice_id: 'mine' },
    owned: true,
  })
})

test('keeps the creation entries available while withholding the catalogue when speech models are absent', async () => {
  vi.mocked(voiceApi.getUserModels).mockResolvedValue([])
  await renderVoices()

  expect(
    await screen.findByText('No speech model is available in this group yet.')
  ).toBeVisible()
  expect(screen.getByRole('link', { name: 'Clone a voice' })).toBeVisible()
  expect(screen.getByRole('link', { name: 'Describe a voice' })).toBeVisible()
  expect(voiceApi.getUserVoiceLibrary).not.toHaveBeenCalled()
  expect(voiceApi.getUserVoices).not.toHaveBeenCalled()
})

const ownedVoice = {
  voice_id: 'mine',
  name: 'Late night',
  labels: {},
  source: 'cloned',
  status: 'done',
  official: true,
  owned_by_me: true,
  engine: 'official',
  can_delete: true,
  visibility: 'private',
} as const

async function openOwnedVoiceMenu() {
  vi.mocked(voiceApi.getUserVoices).mockResolvedValue({
    voices: [ownedVoice],
  })
  const view = await renderVoices()
  await view.user.click(screen.getByRole('tab', { name: 'Your voices' }))
  const row = await screen.findByRole('group', { name: ownedVoice.name })
  await view.user.click(
    within(row).getByRole('button', { name: 'More actions' })
  )
  return view
}

test('renames an owned voice from its menu', async () => {
  const rename = vi
    .spyOn(voiceApi, 'renameUserVoice')
    .mockResolvedValue(undefined)
  const { user } = await openOwnedVoiceMenu()

  await user.click(await screen.findByRole('menuitem', { name: 'Edit' }))
  const name = await screen.findByRole('textbox', { name: 'Voice name' })
  await user.clear(name)
  await user.type(name, 'Midnight')
  await user.click(screen.getByRole('button', { name: 'Save' }))

  expect(rename).toHaveBeenCalledWith(
    'eleven-v4',
    OFFICIAL_VOICE_GROUP,
    ownedVoice.voice_id,
    'Midnight',
    { language_tag: '', gender: '', accent: '' }
  )
})

test('puts an owned voice away only after confirming', async () => {
  const stow = vi.spyOn(voiceApi, 'stowUserVoice').mockResolvedValue(undefined)
  const { user } = await openOwnedVoiceMenu()

  await user.click(await screen.findByRole('menuitem', { name: 'Put away' }))
  expect(stow).not.toHaveBeenCalled()
  const dialog = await screen.findByRole('alertdialog', {
    name: 'Put this voice away?',
  })
  await user.click(within(dialog).getByRole('button', { name: 'Put away' }))

  expect(stow).toHaveBeenCalledWith(
    'eleven-v4',
    OFFICIAL_VOICE_GROUP,
    ownedVoice.voice_id
  )
})

test('deletes an owned voice only after confirming', async () => {
  const remove = vi
    .spyOn(voiceApi, 'deleteUserVoice')
    .mockResolvedValue(undefined)
  const { user } = await openOwnedVoiceMenu()

  await user.click(
    await screen.findByRole('menuitem', { name: 'Delete voice' })
  )
  expect(remove).not.toHaveBeenCalled()
  const dialog = await screen.findByRole('alertdialog', {
    name: 'Delete this voice?',
  })
  await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

  expect(remove).toHaveBeenCalledWith(
    'eleven-v4',
    OFFICIAL_VOICE_GROUP,
    ownedVoice.voice_id
  )
})

test('asks for consent before making an owned voice public', async () => {
  const visibility = vi
    .spyOn(voiceApi, 'updateUserVoiceVisibility')
    .mockResolvedValue(undefined)
  const { user } = await openOwnedVoiceMenu()

  await user.click(await screen.findByRole('menuitem', { name: 'Make public' }))
  expect(visibility).not.toHaveBeenCalled()
  await user.click(await screen.findByRole('button', { name: 'I confirm' }))

  expect(visibility).toHaveBeenCalledWith(
    'eleven-v4',
    OFFICIAL_VOICE_GROUP,
    ownedVoice.voice_id,
    'public'
  )
})
