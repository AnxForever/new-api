import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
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
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getUserVoices, synthesizeSpeech } from '@/features/playground/api'
import { OFFICIAL_VOICE_GROUP } from '@/features/playground/lib/voice/voice-model-options'

import {
  getBYOKAccount,
  listBYOKVoices,
  synthesizeBYOK,
  synthesizeBYOKDialogue,
} from '../api'
import { VoiceBYOK } from '../index'
import {
  listRelayVoices,
  synthesizeRelay,
  synthesizeRelayDialogue,
} from '../relay-api'

vi.mock('../api', () => ({
  getBYOKAccount: vi.fn(),
  listBYOKVoices: vi.fn(),
  synthesizeBYOK: vi.fn(),
  synthesizeBYOKDialogue: vi.fn(),
}))

vi.mock('../relay-api', () => ({
  listRelayVoices: vi.fn(),
  synthesizeRelay: vi.fn(),
  synthesizeRelayDialogue: vi.fn(),
}))

vi.mock('@/features/playground/api', () => ({
  getUserVoices: vi.fn(),
  synthesizeSpeech: vi.fn(),
}))

const STORAGE_KEY = 'newapi:elevenlabs:byok-key'
const RELAY_STORAGE_KEY = 'newapi:elevenlabs:relay-key'
const voices = [{ voice_id: 'voiceTest123', name: 'Test voice' }]

async function renderWorkbench() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const root = createRootRoute()
  const workbench = createRoute({
    getParentRoute: () => root,
    path: '/voice-byok',
    component: VoiceBYOK,
  })
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ['/voice-byok'] }),
    routeTree: root.addChildren([workbench]),
  })
  await router.load()
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
}

const generateButton = () =>
  screen.getByRole('button', { name: /Generate (speech|dialogue)/ })

beforeEach(() => {
  window.localStorage.clear()
  vi.mocked(getBYOKAccount).mockResolvedValue({
    character_count: 0,
    character_limit: 100_000,
    tier: 'creator',
  })
  vi.mocked(listBYOKVoices).mockResolvedValue(voices)
  vi.mocked(listRelayVoices).mockResolvedValue(voices)
  vi.mocked(getUserVoices).mockResolvedValue({
    voices: [
      {
        voice_id: 'site-voice-1',
        name: 'Site voice',
        source: 'cloned',
        status: 'done',
        labels: { gender: 'Male', language: 'English' },
      },
    ],
    official_provider: 'fish',
  })
  vi.mocked(synthesizeBYOK).mockReset()
  vi.mocked(synthesizeBYOKDialogue).mockReset()
  vi.mocked(synthesizeRelay).mockReset()
  vi.mocked(synthesizeRelayDialogue).mockReset()
  vi.mocked(synthesizeSpeech).mockReset()
})

describe('BYOK workbench', () => {
  it('keeps the key form collapsed until it is requested', async () => {
    const user = userEvent.setup()
    await renderWorkbench()
    expect(screen.queryByPlaceholderText('sk_...')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Connect your key' }))
    expect(screen.getByPlaceholderText('sk_...')).toBeVisible()
  })

  it('disables generation until a key is connected', async () => {
    await renderWorkbench()
    expect(
      screen.getByRole('textbox', { name: 'Text to read aloud' })
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Generate speech' })
    ).toBeDisabled()
  })

  it('blocks dialogue when the text has no speaker prefix', async () => {
    window.localStorage.setItem(STORAGE_KEY, 'test-eleven-key')
    const user = userEvent.setup()
    await renderWorkbench()
    await user.click(
      screen.getByRole('button', { name: 'Multi-speaker dialogue' })
    )
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Multi-speaker dialogue' }),
      { target: { value: '一段没有角色前缀的文字。' } }
    )
    expect(
      screen.getByText(
        'No line was recognized. Start each line with “Name:” so the text can be read.'
      )
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Generate dialogue' })
    ).toBeDisabled()
  })

  it('enables dialogue once a line has a speaker and a voice', async () => {
    window.localStorage.setItem(STORAGE_KEY, 'test-eleven-key')
    const user = userEvent.setup()
    await renderWorkbench()
    await waitFor(() =>
      expect(
        screen.getByRole('combobox', { name: 'Voice' })
      ).not.toHaveAttribute('aria-disabled', 'true')
    )
    await user.click(
      screen.getByRole('button', { name: 'Multi-speaker dialogue' })
    )
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Multi-speaker dialogue' }),
      { target: { value: 'Alice: Hello' } }
    )
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Generate dialogue' })
      ).toBeEnabled()
    )
  })

  it('warns instead of truncating a dialogue over the character limit', async () => {
    window.localStorage.setItem(STORAGE_KEY, 'test-eleven-key')
    const user = userEvent.setup()
    await renderWorkbench()
    await user.click(
      screen.getByRole('button', { name: 'Multi-speaker dialogue' })
    )
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Multi-speaker dialogue' }),
      { target: { value: `Alice: ${'好'.repeat(2101)}` } }
    )
    expect(
      screen.getByText('Dialogue is limited to 2000 characters.')
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Generate dialogue' })
    ).toBeDisabled()
    expect(
      screen.getByRole('textbox', { name: 'Multi-speaker dialogue' })
    ).toHaveValue(`Alice: ${'好'.repeat(2101)}`)
  })

  it('uses site voices without an ElevenLabs key', async () => {
    const user = userEvent.setup()
    vi.mocked(synthesizeSpeech).mockResolvedValue(
      new Blob(['audio'], { type: 'audio/mpeg' })
    )
    await renderWorkbench()

    await user.click(screen.getByRole('button', { name: 'Site voices' }))
    await waitFor(() =>
      expect(
        screen.getByRole('combobox', { name: 'Voice' })
      ).not.toHaveAttribute('aria-disabled', 'true')
    )
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Text to read aloud' }),
      { target: { value: 'Hello from site voices' } }
    )
    await user.click(generateButton())

    await waitFor(() =>
      expect(synthesizeSpeech).toHaveBeenCalledWith(
        'eleven-v4',
        'Hello from site voices',
        'site-voice-1',
        { speed: 1 },
        undefined,
        undefined,
        OFFICIAL_VOICE_GROUP
      )
    )
    expect(synthesizeBYOK).not.toHaveBeenCalled()
  })

  it('locks generation while a request is pending and restores it after failure', async () => {
    window.localStorage.setItem(STORAGE_KEY, 'test-eleven-key')
    const user = userEvent.setup()
    let rejectRequest!: (reason: Error) => void
    vi.mocked(synthesizeBYOK).mockReturnValue(
      new Promise<Blob>((_resolve, reject) => {
        rejectRequest = reject
      })
    )
    await renderWorkbench()
    await waitFor(() =>
      expect(
        screen.getByRole('combobox', { name: 'Voice' })
      ).not.toHaveAttribute('aria-disabled', 'true')
    )
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Text to read aloud' }),
      { target: { value: 'Hello' } }
    )
    await waitFor(() => expect(generateButton()).toBeEnabled())
    await user.click(generateButton())
    expect(generateButton()).toBeDisabled()
    await act(async () => rejectRequest(new Error('请求失败，请稍后再试')))
    await waitFor(() => expect(generateButton()).toBeEnabled())
  })

  it('shows the 11labs key form without exposing the BYOK form', async () => {
    const user = userEvent.setup()
    await renderWorkbench()

    await user.click(screen.getByRole('button', { name: '11labs channel' }))
    await user.click(screen.getByRole('button', { name: 'Connect your key' }))

    expect(screen.getByPlaceholderText('New API key')).toBeVisible()
    expect(screen.queryByPlaceholderText('sk_...')).not.toBeInTheDocument()
  })

  it('generates through the 11labs channel with an authorized relay key', async () => {
    window.localStorage.setItem(RELAY_STORAGE_KEY, 'test-relay-key')
    vi.mocked(synthesizeRelay).mockResolvedValue(
      new Blob(['audio'], { type: 'audio/mpeg' })
    )
    const user = userEvent.setup()
    await renderWorkbench()

    await user.click(screen.getByRole('button', { name: '11labs channel' }))
    await waitFor(() =>
      expect(
        screen.getByRole('combobox', { name: 'Voice' })
      ).not.toHaveAttribute('aria-disabled', 'true')
    )
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Text to read aloud' }),
      { target: { value: 'Hello from 11labs' } }
    )
    await user.click(generateButton())

    await waitFor(() =>
      expect(synthesizeRelay).toHaveBeenCalledWith(
        'test-relay-key',
        expect.objectContaining({
          voiceId: 'voiceTest123',
          text: 'Hello from 11labs',
          modelId: 'eleven_multilingual_v2',
        })
      )
    )
    expect(synthesizeBYOK).not.toHaveBeenCalled()
    expect(synthesizeSpeech).not.toHaveBeenCalled()
  })

  it('keeps 11labs generation disabled when the relay key is rejected', async () => {
    vi.mocked(listRelayVoices).mockRejectedValue(new Error('Invalid relay key'))
    const user = userEvent.setup()
    await renderWorkbench()

    await user.click(screen.getByRole('button', { name: '11labs channel' }))
    await user.click(screen.getByRole('button', { name: 'Connect your key' }))
    fireEvent.change(screen.getByPlaceholderText('New API key'), {
      target: { value: 'rejected-relay-key' },
    })
    const form = screen.getByPlaceholderText('New API key').closest('.bg-card')
    if (!(form instanceof HTMLElement)) {
      throw new Error('11labs key form not found')
    }
    await user.click(within(form).getByRole('button', { name: 'Connect' }))

    expect(await screen.findByText('Invalid relay key')).toBeVisible()
    expect(generateButton()).toBeDisabled()
  })
})
