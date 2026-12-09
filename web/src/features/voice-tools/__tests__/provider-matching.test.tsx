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
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, test, vi } from 'vitest'

import type { VoiceLibraryItem } from '@/features/playground/types'

import type { UserVoiceCapabilities } from '../api'
import { DialogueForm, LongTtsForm, MediaTaskForm } from '../user-voice-jobs'

const { createUserVoiceJob } = vi.hoisted(() => ({
  createUserVoiceJob: vi.fn(),
}))

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  createUserVoiceJob,
}))

vi.mock('@/features/playground/components/voice/voice-library-dialog', () => ({
  VoiceLibraryDialog: (props: {
    open: boolean
    onOpenChange: (open: boolean) => void
    onSelect: (voice: VoiceLibraryItem) => void
  }) =>
    props.open ? (
      <button
        type='button'
        onClick={() => {
          props.onOpenChange(false)
          props.onSelect({
            voice_id: 'fish-voice1',
            name: 'Fish Voice One',
            source: 'official',
            labels: { language: 'English' },
            provider: 'fish',
          })
        }}
      >
        Choose Fish Voice One
      </button>
    ) : null,
}))

const models: UserVoiceCapabilities['models'] = [
  {
    id: 'eleven-v4',
    upstream_id: 'eleven_v4',
    provider: 'fish',
    purpose: 'tts',
  },
]

function renderForm(node: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(<QueryClientProvider client={client}>{node}</QueryClientProvider>)
  return userEvent.setup()
}

async function chooseVoice(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Voice library' }))
  await user.click(
    await screen.findByRole('button', { name: 'Choose Fish Voice One' })
  )
}

beforeEach(() => {
  createUserVoiceJob.mockReset()
  createUserVoiceJob.mockResolvedValue({
    id: 'task-1',
    kind: 'tts',
    status: 'pending',
    created_at: '2026-12-04T00:00:00Z',
  })
})

describe('voice job provider matching', () => {
  test('submits long TTS with a Fish model and voice on the official route', async () => {
    const user = renderForm(
      <LongTtsForm group='语音-官方' billingModel='eleven-v4' models={models} />
    )
    await user.click(screen.getByRole('combobox', { name: 'Model' }))
    await user.click(await screen.findByRole('option', { name: 'eleven-v4' }))
    await chooseVoice(user)
    await user.type(
      screen.getByRole('textbox', { name: 'Text to synthesize' }),
      'Hello from Fish.'
    )
    const submit = screen.getByRole('button', { name: 'Create voice task' })
    await waitFor(() => expect(submit).toBeEnabled())
    await user.click(submit)

    await waitFor(() =>
      expect(createUserVoiceJob).toHaveBeenCalledWith(
        'tts',
        expect.objectContaining({
          model_id: 'eleven_v4',
          provider: 'elevenlabs',
          voice_id: 'fish-voice1',
        })
      )
    )
  })

  test('does not let a Fish voice select the MiniMax route for long TTS', async () => {
    const user = renderForm(
      <LongTtsForm
        group='语音-第三方'
        billingModel='speech-2.8-hd'
        models={[
          ...models,
          {
            id: 'speech-2.8-hd',
            upstream_id: 'speech-2.8-hd',
            provider: 'minimax',
            purpose: 'tts',
          },
        ]}
      />
    )
    await user.click(screen.getByRole('combobox', { name: 'Model' }))
    await user.click(
      await screen.findByRole('option', { name: 'speech-2.8-hd' })
    )
    await chooseVoice(user)
    await user.type(
      screen.getByRole('textbox', { name: 'Text to synthesize' }),
      'This must not be submitted.'
    )

    expect(
      screen.getByRole('button', { name: 'Create voice task' })
    ).toBeDisabled()
    expect(createUserVoiceJob).not.toHaveBeenCalled()
  })

  test('accepts Fish voices for both dialogue speakers on the official route', async () => {
    const user = renderForm(
      <DialogueForm
        group='语音-官方'
        billingModel='eleven-v4'
        models={models}
      />
    )
    await user.type(
      screen.getByRole('textbox', { name: 'Multi-speaker dialogue' }),
      'Alice: Hello.\nBob: Hi.'
    )
    const chooseButtons = screen.getAllByRole('button', {
      name: 'Choose voice',
    })
    expect(chooseButtons).toHaveLength(2)
    await user.click(chooseButtons[0])
    await user.click(
      await screen.findByRole('button', { name: 'Choose Fish Voice One' })
    )
    await user.click(chooseButtons[1])
    await user.click(
      await screen.findByRole('button', { name: 'Choose Fish Voice One' })
    )
    const submit = screen.getByRole('button', { name: 'Generate dialogue' })
    await waitFor(() => expect(submit).toBeEnabled())
    await user.click(submit)

    await waitFor(() =>
      expect(createUserVoiceJob).toHaveBeenCalledWith(
        'dialogue',
        expect.objectContaining({
          speakers: {
            Alice: expect.objectContaining({
              provider: 'elevenlabs',
              voice_id: 'fish-voice1',
              model_id: 'eleven_v4',
            }),
            Bob: expect.objectContaining({
              provider: 'elevenlabs',
              voice_id: 'fish-voice1',
              model_id: 'eleven_v4',
            }),
          },
        })
      )
    )
  })

  test('accepts a Fish target voice for voice changing', async () => {
    const user = renderForm(
      <MediaTaskForm
        kind='changer'
        group='语音-官方'
        billingModel='eleven-v4'
        models={models}
      />
    )
    await user.upload(
      screen.getByLabelText(/Select audio/),
      new File(['audio'], 'source.mp3', { type: 'audio/mpeg' })
    )
    await chooseVoice(user)
    const submit = screen.getByRole('button', { name: 'Convert voice' })
    await waitFor(() => expect(submit).toBeEnabled())
    await user.click(submit)

    await waitFor(() => expect(createUserVoiceJob).toHaveBeenCalled())
    const form = createUserVoiceJob.mock.calls[0][1] as FormData
    expect(form.get('voice_id')).toBe('fish-voice1')
    expect(form.get('model_id')).toBe('eleven_multilingual_sts_v2')
  })
})
