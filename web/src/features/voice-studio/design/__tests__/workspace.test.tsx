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
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import * as voiceApi from '@/features/playground/api'
import { OFFICIAL_VOICE_GROUP } from '@/features/playground/lib/voice/voice-model-options'

import { VoiceDesignWorkspace } from '..'

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(
    () => undefined
  )
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(
    () => undefined
  )
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function renderWorkspace() {
  const root = createRootRoute()
  const design = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio/design',
    component: VoiceDesignWorkspace,
  })
  const tts = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio',
    component: () => <h1>Text to speech workspace</h1>,
  })
  const router = createRouter({
    routeTree: root.addChildren([design, tts]),
    history: createMemoryHistory({ initialEntries: ['/voice-studio/design'] }),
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
  return router
}

function mockOfficialAccess() {
  vi.spyOn(voiceApi, 'getUserGroups').mockResolvedValue([
    { value: OFFICIAL_VOICE_GROUP, label: OFFICIAL_VOICE_GROUP, ratio: 1 },
  ])
  vi.spyOn(voiceApi, 'getUserModels').mockResolvedValue([
    { value: 'eleven-v4', label: 'Eleven v4' },
  ])
  return vi.spyOn(voiceApi, 'getUserVoices')
}

test('withholds previews without the official group', async () => {
  vi.spyOn(voiceApi, 'getUserGroups').mockResolvedValue([
    { value: 'standard', label: 'Standard', ratio: 1 },
  ])
  const models = vi.spyOn(voiceApi, 'getUserModels')
  await renderWorkspace()

  expect(await screen.findByText('Unavailable')).toBeVisible()
  expect(
    screen.queryByRole('button', { name: 'Generate' })
  ).not.toBeInTheDocument()
  expect(models).not.toHaveBeenCalled()
})

test('Fish mode offers Voice Design but withholds remix controls', async () => {
  mockOfficialAccess().mockResolvedValue({
    voices: [],
    official_provider: 'fish',
    official_capabilities: {
      streaming: true,
      timestamps: true,
      audio_tags: true,
      pronunciation_dictionaries: true,
      audio_effects: false,
      speed: true,
      stability: false,
      similarity_boost: false,
      style: false,
      speaker_boost: false,
      voice_design: true,
    },
  })
  await renderWorkspace()

  expect(await screen.findByRole('button', { name: 'Generate' })).toBeVisible()
  expect(
    screen.queryByRole('button', { name: 'Remix my voice' })
  ).not.toBeInTheDocument()
})

test('remix choices only list the caller’s ready official voices', async () => {
  mockOfficialAccess().mockResolvedValue({
    voices: [
      {
        voice_id: 'mine',
        name: 'My official voice',
        source: 'cloned',
        labels: {},
        status: 'done',
        engine: 'official',
        owned_by_me: true,
      },
      {
        voice_id: 'shared',
        name: 'Shared official voice',
        source: 'cloned',
        labels: {},
        status: 'done',
        engine: 'official',
        owned_by_me: false,
      },
      {
        voice_id: 'stowed',
        name: 'My stowed voice',
        source: 'cloned',
        labels: {},
        status: 'stowed',
        engine: 'official',
        owned_by_me: true,
      },
    ],
  })
  await renderWorkspace()
  const user = userEvent.setup()
  const remix = await screen.findByRole('button', { name: 'Remix my voice' })
  await waitFor(() => expect(remix).toBeEnabled())
  await user.click(remix)
  await user.click(screen.getByRole('combobox', { name: 'Which voice?' }))

  expect(
    await screen.findByRole('option', { name: 'My official voice' })
  ).toBeVisible()
  expect(
    screen.queryByRole('option', { name: 'Shared official voice' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('option', { name: 'My stowed voice' })
  ).not.toBeInTheDocument()
})

test('explains the minimum prompt length without submitting incomplete drafts', async () => {
  mockOfficialAccess().mockResolvedValue({ voices: [] })
  const request = vi.spyOn(voiceApi, 'previewDesignVoice')
  await renderWorkspace()

  const prompt = await screen.findByRole('textbox', {
    name: 'What should the voice sound like?',
  })
  const generate = screen.getByRole('button', { name: 'Generate' })
  fireEvent.change(prompt, { target: { value: '  warm  ' } })
  expect(prompt).toHaveAccessibleDescription('Enter at least 8 characters')
  expect(generate).toBeDisabled()

  fireEvent.change(prompt, { target: { value: 'Warm narrator' } })
  expect(prompt).not.toHaveAccessibleDescription()
  expect(generate).toBeEnabled()
  expect(request).not.toHaveBeenCalled()
})

test('auditions and saves the selected take, then opens speech with that saved voice', async () => {
  mockOfficialAccess().mockResolvedValue({ voices: [] })
  const preview = vi.spyOn(voiceApi, 'previewDesignVoice').mockResolvedValue({
    description: 'A warm radio narrator',
    previews: [
      { generated_voice_id: 'take-1', audio_base_64: 'AAAA', language: 'en' },
      { generated_voice_id: 'take-2', audio_base_64: 'BBBB', language: 'en' },
    ],
    previews_left: 2,
  })
  const save = vi
    .spyOn(voiceApi, 'createDesignVoice')
    .mockResolvedValue({ id: 'saved-voice' })
  const router = await renderWorkspace()
  const user = userEvent.setup()
  const description = await screen.findByLabelText(
    'What should the voice sound like?'
  )
  const editor = screen.getByRole('region', { name: 'Describe a voice' })
  const generateButton = within(editor).getByRole('button', {
    name: 'Generate',
  })
  expect(generateButton).toBeDisabled()
  expect(
    screen.queryByRole('region', { name: 'Preview' })
  ).not.toBeInTheDocument()
  fireEvent.change(description, { target: { value: 'A warm radio narrator' } })
  await user.click(generateButton)
  const previewRegion = await screen.findByRole('region', { name: 'Preview' })
  expect(
    previewRegion.compareDocumentPosition(editor) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
  const previewControls = within(previewRegion)
  expect(
    previewControls.getByRole('heading', { name: 'Preview' })
  ).toHaveFocus()
  const selectButtons = await previewControls.findAllByRole('button', {
    name: 'Use this take',
  })
  const saveButton = previewControls.getByRole('button', {
    name: 'Save this voice',
  })
  expect(saveButton).toBeDisabled()
  expect(preview).toHaveBeenCalledWith(
    'eleven-v4',
    OFFICIAL_VOICE_GROUP,
    'A warm radio narrator',
    { model_id: 'eleven_ttv_v3' }
  )

  const audition = previewControls.getByRole('button', {
    name: 'Preview Take 2',
  })
  audition.focus()
  await user.keyboard('{Enter}')
  expect(audition).toHaveAttribute('aria-expanded', 'true')
  const player = previewControls.getByRole('group', { name: 'Take 2' })
  expect(audition.closest('li')).toContainElement(player)
  expect(player).toBeVisible()
  expect(saveButton).toBeDisabled()
  await user.click(selectButtons[1])
  fireEvent.change(previewControls.getByLabelText('Voice name'), {
    target: { value: 'My narrator' },
  })
  await user.click(saveButton)

  expect(
    await screen.findByText('Voice saved to the official account')
  ).toBeVisible()
  expect(save).toHaveBeenCalledWith('eleven-v4', OFFICIAL_VOICE_GROUP, {
    name: 'My narrator',
    description: 'A warm radio narrator',
    generated_voice_id: 'take-2',
    language: 'en',
  })
  await user.click(screen.getByRole('button', { name: 'Text to speech' }))
  await screen.findByRole('heading', { name: 'Text to speech workspace' })
  expect(router.state.location.href).toBe('/voice-studio?tool=single')
  expect(router.state.location.state.creatorVoiceId).toBe('saved-voice')
})

test('keeps save unavailable and respects exhausted preview quota after an empty response', async () => {
  mockOfficialAccess().mockResolvedValue({ voices: [] })
  const preview = vi.spyOn(voiceApi, 'previewDesignVoice').mockResolvedValue({
    description: 'A warm radio narrator',
    previews: [],
    previews_left: 0,
  })
  await renderWorkspace()
  const user = userEvent.setup()
  fireEvent.change(
    await screen.findByLabelText('What should the voice sound like?'),
    {
      target: { value: 'A warm radio narrator' },
    }
  )
  await user.click(screen.getByRole('button', { name: 'Generate' }))

  expect(await screen.findByText(/Previews left today:/)).toBeVisible()
  const generate = screen.getByRole('button', { name: 'Generate' })
  expect(generate).toBeDisabled()
  await user.click(generate)
  expect(preview).toHaveBeenCalledTimes(1)
  expect(
    screen.queryByRole('button', { name: 'Save this voice' })
  ).not.toBeInTheDocument()
})

test('an example card fills the prompt and moves focus into it', async () => {
  mockOfficialAccess().mockResolvedValue({ voices: [] })
  await renderWorkspace()
  const user = userEvent.setup()
  const examples = await screen.findByRole('region', {
    name: 'Start from an example',
  })
  const card = within(examples).getByRole('button', {
    name: /Late-night radio host/,
  })
  expect(card).toHaveAttribute('aria-pressed', 'false')
  await user.click(card)

  const prompt = screen.getByRole('textbox', {
    name: 'What should the voice sound like?',
  })
  expect(prompt).toHaveValue(
    'A low, warm adult male voice, like a late-night radio host speaking slowly and close to the microphone.'
  )
  expect(prompt).toHaveFocus()
  expect(card).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('button', { name: 'Generate' })).toBeEnabled()
})

test('the mode switch swaps examples for remix tweaks', async () => {
  mockOfficialAccess().mockResolvedValue({
    voices: [
      {
        voice_id: 'mine',
        name: 'My official voice',
        source: 'cloned',
        labels: {},
        status: 'done',
        engine: 'official',
        owned_by_me: true,
      },
    ],
  })
  await renderWorkspace()
  const user = userEvent.setup()
  const modes = await screen.findByRole('group', { name: 'Voice design mode' })
  const remix = within(modes).getByRole('button', { name: 'Remix my voice' })
  await waitFor(() => expect(remix).toBeEnabled())
  await user.click(remix)

  expect(remix).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('combobox', { name: 'Which voice?' })).toBeVisible()
  expect(screen.getByRole('region', { name: 'Quick tweaks' })).toBeVisible()
  expect(
    screen.queryByRole('region', { name: 'Start from an example' })
  ).not.toBeInTheDocument()
})
