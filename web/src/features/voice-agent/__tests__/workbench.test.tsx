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
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getUserGroups,
  getUserModels,
  getUserVoices,
  sendChatCompletion,
  synthesizeSpeech,
} from '@/features/playground/api'
import type { ChatCompletionResponse } from '@/features/playground/types'
import { useAuthStore } from '@/stores/auth-store'

import { VoiceAgent } from '..'

vi.mock('@/features/playground/api', () => ({
  describeSpeechError: vi.fn(),
  explainSpeechError: vi.fn(async () => ({ message: '', needsTopUp: false })),
  getUserGroups: vi.fn(),
  getUserModels: vi.fn(),
  getUserVoices: vi.fn(),
  sendChatCompletion: vi.fn(),
  synthesizeSpeech: vi.fn(),
}))

function chatReply(content?: string): ChatCompletionResponse {
  return {
    id: 'chat-test',
    object: 'chat.completion',
    created: 1,
    model: 'test-chat',
    choices:
      content === undefined
        ? []
        : [
            {
              index: 0,
              message: { role: 'assistant', content },
              finish_reason: 'stop',
            },
          ],
  }
}

function renderWorkbench() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <VoiceAgent />
    </QueryClientProvider>
  )
  return userEvent.setup()
}

function messageInput() {
  return screen.getByRole('textbox', { name: 'Send message' })
}

async function openPreview(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Preview' }))
  return screen.findByRole('dialog', { name: 'Preview' })
}

async function sendMessage(
  user: ReturnType<typeof userEvent.setup>,
  message: string
) {
  await user.type(messageInput(), message)
  const send = screen.getByRole('button', { name: 'Send message' })
  await waitFor(() => expect(send).toBeEnabled())
  await user.click(send)
}

beforeEach(() => {
  window.localStorage.clear()
  useAuthStore.getState().auth.setUser({
    id: 9,
    username: 'agent-tester',
    role: 1,
    group: 'default',
  })
  vi.mocked(getUserGroups).mockResolvedValue([
    { value: 'default', label: 'Default', ratio: 1 },
  ])
  vi.mocked(getUserModels).mockImplementation(async (_, purpose) => {
    return purpose === 'audio'
      ? [{ value: 'eleven-v4', label: 'Eleven v4' }]
      : [{ value: 'test-chat', label: 'Test Chat' }]
  })
  vi.mocked(getUserVoices).mockResolvedValue({
    voices: [
      {
        voice_id: 'voice1',
        name: 'Voice One',
        source: 'preset',
        status: 'done',
        labels: {},
        provider: 'elevenlabs',
      },
    ],
  })
  vi.mocked(sendChatCompletion).mockReset()
  vi.mocked(synthesizeSpeech).mockReset()
})

afterEach(() => {
  useAuthStore.getState().auth.reset()
  window.localStorage.clear()
  vi.unstubAllGlobals()
})

describe('Voice Agent workbench', () => {
  it('keeps the prompt in the editor and the unsent message in Preview when closing and reopening', async () => {
    const user = renderWorkbench()
    const preview = screen.getByRole('button', { name: 'Preview' })
    expect(screen.queryByRole('textbox', { name: 'Send message' })).toBeNull()
    await user.type(
      screen.getByRole('textbox', { name: 'System Prompt' }),
      'You are a hotel concierge.'
    )
    const dialog = await openPreview(user)
    await user.type(messageInput(), 'Do you take reservations?')
    await user.keyboard('{Escape}')

    await waitFor(() => expect(preview).toHaveFocus())
    expect(dialog).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    expect(screen.getByRole('textbox', { name: 'System Prompt' })).toHaveValue(
      'You are a hotel concierge.'
    )

    await openPreview(user)
    expect(messageInput()).toHaveValue('Do you take reservations?')
    expect(sendChatCompletion).not.toHaveBeenCalled()
  })

  it('keeps the mobile preview inside the visible viewport when the keyboard is open', async () => {
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal(
      'visualViewport',
      Object.assign(new EventTarget(), { height: 416, offsetTop: 28 })
    )
    const dialog = await openPreview(renderWorkbench())

    expect(dialog).toHaveStyle({ height: '416px', top: '28px' })
    expect(messageInput()).toBeVisible()
  })

  it('includes the system prompt and earlier turns in the next chat request', async () => {
    vi.mocked(sendChatCompletion)
      .mockResolvedValueOnce(chatReply('I can recommend a room.'))
      .mockResolvedValueOnce(chatReply('The courtyard room is quiet.'))
    const user = renderWorkbench()

    await user.type(
      screen.getByRole('textbox', { name: 'System Prompt' }),
      'You are a hotel concierge.'
    )
    await openPreview(user)
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
    await sendMessage(user, 'Do you have rooms?')
    expect(await screen.findByText('I can recommend a room.')).toBeVisible()
    await sendMessage(user, 'Is it quiet?')
    expect(
      await screen.findByText('The courtyard room is quiet.')
    ).toBeVisible()

    expect(vi.mocked(sendChatCompletion).mock.calls[1]?.[0]).toMatchObject({
      model: 'test-chat',
      group: 'default',
      stream: false,
      messages: [
        { role: 'system', content: 'You are a hotel concierge.' },
        { role: 'user', content: 'Do you have rooms?' },
        { role: 'assistant', content: 'I can recommend a room.' },
        { role: 'user', content: 'Is it quiet?' },
      ],
    })
  })

  it('generates a playable audio clip only when the user chooses a reply', async () => {
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = vi.fn(() => 'blob:agent-reply')
        static revokeObjectURL = vi.fn()
      }
    )
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    vi.mocked(sendChatCompletion).mockResolvedValue(
      chatReply('The museum opens at nine.')
    )
    vi.mocked(synthesizeSpeech).mockResolvedValue(
      new Blob(['audio'], { type: 'audio/mpeg' })
    )
    vi.mocked(getUserVoices).mockResolvedValueOnce({
      voices: [
        {
          voice_id: 'voice1',
          name: 'Voice One',
          source: 'preset',
          status: 'done',
          labels: {},
          provider: 'elevenlabs',
        },
        {
          voice_id: 'voice2',
          name: 'Voice Two',
          source: 'preset',
          status: 'done',
          labels: { language: 'English' },
          provider: 'elevenlabs',
        },
      ],
    })
    const user = renderWorkbench()
    const voices = screen.getByRole('combobox', { name: 'Voice' })
    await waitFor(() => expect(voices).toBeEnabled())
    await user.click(voices)
    const search = await screen.findByPlaceholderText('Search voices...')
    await user.type(search, 'English')
    await user.click(screen.getByRole('option', { name: 'Voice Two' }))
    await openPreview(user)

    await sendMessage(user, 'When does the museum open?')
    const generate = await screen.findByRole('button', {
      name: 'Generate speech',
    })
    expect(synthesizeSpeech).not.toHaveBeenCalled()
    await waitFor(() => expect(generate).toBeEnabled())
    await user.click(generate)

    const player = await screen.findByRole('group', { name: 'Voice Two' })
    expect(within(player).getByRole('button', { name: 'Play' })).toBeEnabled()
    expect(vi.mocked(synthesizeSpeech).mock.calls[0]?.slice(0, 3)).toEqual([
      'eleven-v4',
      'The museum opens at nine.',
      'voice2',
    ])
  })

  it('offers Fish voices for an ElevenLabs speech model', async () => {
    vi.mocked(getUserVoices).mockResolvedValueOnce({
      voices: [
        {
          voice_id: 'fish-voice1',
          name: 'Fish Voice One',
          source: 'official',
          status: 'done',
          labels: { language: 'English' },
          provider: 'fish',
        },
      ],
    })
    const user = renderWorkbench()
    const voices = screen.getByRole('combobox', { name: 'Voice' })
    await waitFor(() => expect(voices).toBeEnabled())
    await user.click(voices)
    await user.click(
      await screen.findByRole('option', { name: 'Fish Voice One' })
    )
    expect(
      screen.queryByText(
        'No compatible voices are available for this speech model.'
      )
    ).not.toBeInTheDocument()
    expect(voices).toHaveTextContent('Fish Voice One')
  })

  it('does not offer Fish voices for a MiniMax speech model', async () => {
    vi.mocked(getUserModels).mockImplementation(async (_, purpose) =>
      purpose === 'audio'
        ? [{ value: 'speech-2.8-hd', label: 'MiniMax speech' }]
        : [{ value: 'test-chat', label: 'Test Chat' }]
    )
    vi.mocked(getUserVoices).mockResolvedValueOnce({
      voices: [
        {
          voice_id: 'fish-voice1',
          name: 'Fish Voice One',
          source: 'official',
          status: 'done',
          labels: { language: 'English' },
          provider: 'fish',
        },
      ],
    })
    renderWorkbench()

    expect(
      await screen.findByText(
        'No compatible voices are available for this speech model.'
      )
    ).toBeVisible()
    expect(screen.getByRole('combobox', { name: 'Voice' })).toBeDisabled()
  })

  it.each(['an empty model reply', 'a failed chat request'])(
    'shows a retryable preview error and restores the draft after %s',
    async (failure) => {
      const errorToast = vi.spyOn(toast, 'error').mockReturnValue('chat-error')
      if (failure === 'an empty model reply') {
        vi.mocked(sendChatCompletion).mockResolvedValueOnce(chatReply())
      } else {
        vi.mocked(sendChatCompletion).mockRejectedValueOnce(
          new Error('Offline')
        )
      }
      const user = renderWorkbench()
      const preview = await openPreview(user)

      await sendMessage(user, 'Check tomorrow’s opening times.')
      expect(await within(preview).findByRole('alert')).toHaveTextContent(
        failure === 'an empty model reply'
          ? 'Assistant could not respond. Please try again.'
          : 'Offline'
      )

      expect(messageInput()).toHaveValue('Check tomorrow’s opening times.')
      expect(messageInput()).toHaveFocus()
      expect(
        await screen.findByRole('button', { name: 'Send message' })
      ).toBeEnabled()
      expect(errorToast).not.toHaveBeenCalled()
      expect(synthesizeSpeech).not.toHaveBeenCalled()
    }
  )

  it('shows a pending turn then restores the exact draft and discards a late reply on stop', async () => {
    let requestSignal: AbortSignal | undefined
    let resolveChat: (response: ChatCompletionResponse) => void = () => {}
    const response = new Promise<ChatCompletionResponse>((resolve) => {
      resolveChat = resolve
    })
    vi.mocked(sendChatCompletion).mockImplementationOnce((_, signal) => {
      requestSignal = signal
      return response
    })
    const user = renderWorkbench()
    await openPreview(user)

    await sendMessage(user, '  Where is the nearest station?  ')
    const transcript = screen.getByRole('log')
    expect(
      within(transcript).getByText('Where is the nearest station?')
    ).toBeVisible()
    expect(within(transcript).getByRole('status')).toHaveTextContent(
      'Thinking...'
    )
    expect(messageInput()).toHaveValue('')
    await user.click(await screen.findByRole('button', { name: 'Stop' }))
    expect(requestSignal?.aborted).toBe(true)

    await act(async () => resolveChat(chatReply('A late reply.')))

    expect(
      await screen.findByRole('button', { name: 'Send message' })
    ).toBeEnabled()
    expect(messageInput()).toHaveValue('  Where is the nearest station?  ')
    expect(
      within(transcript).queryByText('Where is the nearest station?')
    ).toBeNull()
    expect(screen.queryByText('A late reply.')).not.toBeInTheDocument()
  })

  it('explains why the preview cannot send when no chat model is available', async () => {
    vi.mocked(getUserModels).mockImplementation(async (_, purpose) =>
      purpose === 'audio' ? [{ value: 'eleven-v4', label: 'Eleven v4' }] : []
    )
    const preview = await openPreview(renderWorkbench())
    await waitFor(() =>
      expect(within(preview).getByRole('status')).toHaveTextContent(
        'No models available'
      )
    )
    expect(messageInput()).toHaveAccessibleDescription('No models available')
    expect(
      within(preview).getByRole('button', { name: 'Send message' })
    ).toBeDisabled()
  })

  it('keeps Shift+Enter as a newline and sends the preview message with Enter', async () => {
    vi.mocked(sendChatCompletion).mockResolvedValue(chatReply('Hello.'))
    const user = renderWorkbench()
    await openPreview(user)
    const input = messageInput()
    await user.type(input, 'First line')
    await user.keyboard('{Shift>}{Enter}{/Shift}Second line')
    expect(input).toHaveValue('First line\nSecond line')
    expect(sendChatCompletion).not.toHaveBeenCalled()

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled()
    )
    await user.keyboard('{Enter}')

    expect(await screen.findByText('Hello.')).toBeVisible()
    expect(vi.mocked(sendChatCompletion).mock.calls[0]?.[0].messages).toEqual([
      { role: 'user', content: 'First line\nSecond line' },
    ])
  })

  it('formats assistant markdown while keeping raw HTML and remote media inert', async () => {
    vi.mocked(sendChatCompletion).mockResolvedValue(
      chatReply(
        '## Result\n\n**Ready**\n\n<img src="https://example.invalid/html.png" alt="HTML">\n\n![Remote](https://example.invalid/remote.png)\n\n[Untrusted](https://example.invalid/link)'
      )
    )
    const user = renderWorkbench()
    const preview = await openPreview(user)
    await sendMessage(user, 'Format the result')

    expect(
      await within(preview).findByRole('heading', { name: 'Result' })
    ).toBeVisible()
    expect(within(preview).getByText('Ready')).toBeVisible()
    expect(within(preview).queryByRole('img')).toBeNull()
    expect(
      within(preview).queryByRole('link', { name: 'Untrusted' })
    ).toBeNull()
  })
})
