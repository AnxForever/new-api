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

import { usePlaygroundVoice } from '@/features/playground/hooks/use-playground-voice'

import * as apiModule from '../../../api'
import { STORAGE_KEYS } from '../../../constants'
import type { Message } from '../../../types'
import { PlaygroundVoice } from '../playground-voice'

const savedConfig = {
  model: 'eleven-v4',
  provider: 'elevenlabs',
  voiceId: 'eleven-selected-voice',
  voiceProvider: 'elevenlabs',
  libraryVoice: {
    voice_id: 'eleven-selected-voice',
    name: 'My chosen ElevenLabs voice',
    source: 'library',
    provider: 'elevenlabs',
  },
  autoSpeak: false,
  settings: {
    stability: 0.65,
    similarityBoost: 0.8,
    style: 0.2,
    useSpeakerBoost: false,
    speed: 1.1,
    pitch: 3,
    vol: 1.2,
  },
  speechFilter: 'all',
  pronunciations: [],
  segmentChars: 5000,
  segmentationMode: 'auto',
}

const voices = {
  voices: [
    {
      voice_id: 'eleven-selected-voice',
      name: 'My chosen ElevenLabs voice',
      labels: { gender: 'female', language: 'English' },
      source: 'preset',
      status: 'ready',
    },
  ],
  default_voice_id: 'eleven-selected-voice',
}

const miniMaxLibrary = {
  voices: [
    {
      voice_id: '753684223640958',
      name: 'MiniMax Mandarin voice',
      source: 'minimax',
      provider: 'minimax',
      description: 'System voice available on the selected MiniMax provider.',
      preview_proxied: true,
      labels: { language: 'Chinese (Mandarin)' },
    },
  ],
  page: 0,
  has_more: false,
  source: 'minimax',
}

const messages: Message[] = []

function VoiceProviderHarness() {
  const voice = usePlaygroundVoice({ group: 'default', messages })

  return (
    <PlaygroundVoice
      groups={[{ value: 'default', label: 'Default', ratio: 1 }]}
      group='default'
      onGroupChange={vi.fn()}
      voice={voice}
    />
  )
}

describe('Playground voice provider selection', () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.localStorage.setItem(STORAGE_KEYS.VOICE, JSON.stringify(savedConfig))
    vi.spyOn(apiModule, 'getUserModels').mockResolvedValue([
      { value: 'eleven-v4', label: 'v4' },
      { value: 'speech-2.8-hd', label: 'Speech 2.8 HD' },
      { value: 'speech-2.8-turbo', label: 'Speech 2.8 Turbo' },
    ])
    vi.spyOn(apiModule, 'getUserVoices').mockResolvedValue(voices)
    vi.spyOn(apiModule, 'getUserVoiceLibrary').mockResolvedValue(miniMaxLibrary)
    vi.spyOn(apiModule, 'listVoiceGenerations').mockResolvedValue([])
  })

  test('keeps the draft and selected voice when changing models and blocks mismatched voices', async () => {
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness />
      </QueryClientProvider>
    )

    const textInput = await screen.findByPlaceholderText(
      'Enter the text you want to hear...'
    )
    const providerControl = await screen.findByRole('combobox', {
      name: 'Speech provider',
    })
    await user.type(textInput, 'MiniMax voice check')
    await user.click(providerControl)
    await user.click(await screen.findByRole('option', { name: 'MiniMax' }))

    expect(
      await screen.findByText(
        /The selected voice belongs to ElevenLabs, but the selected model uses MiniMax/
      )
    ).toBeInTheDocument()
    expect(textInput).toHaveValue('MiniMax voice check')
    expect(
      screen.getByRole('button', { name: 'Generate speech' })
    ).toBeDisabled()

    const selected = JSON.parse(
      window.localStorage.getItem(STORAGE_KEYS.VOICE) ?? 'null'
    )
    expect(selected).toMatchObject({
      model: 'speech-2.8-turbo',
      voiceId: 'eleven-selected-voice',
      voiceProvider: 'elevenlabs',
      libraryVoice: { voice_id: 'eleven-selected-voice' },
      settings: { speed: 1.1, pitch: 3, vol: 1.2 },
    })
    queryClient.clear()
  })

  test('selecting a MiniMax library voice clears the provider mismatch without starting generation', async () => {
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness />
      </QueryClientProvider>
    )

    const providerControl = await screen.findByRole('combobox', {
      name: 'Speech provider',
    })
    await user.type(textInputForSpeech(), 'Preview the selected provider')
    await user.click(providerControl)
    await user.click(await screen.findByRole('option', { name: 'MiniMax' }))

    await screen.findByText(/The selected voice belongs to ElevenLabs/)
    await user.click(screen.getByRole('button', { name: 'Browse library' }))
    await screen.findByText('MiniMax Mandarin voice')
    await user.click(screen.getByRole('button', { name: 'Use' }))

    await waitFor(() => {
      expect(
        screen.queryByText(/The selected voice belongs to ElevenLabs/)
      ).not.toBeInTheDocument()
    })
    expect(textInputForSpeech()).toHaveValue('Preview the selected provider')
    expect(
      screen.getByRole('button', { name: 'Generate speech' })
    ).toBeEnabled()
    const selected = JSON.parse(
      window.localStorage.getItem(STORAGE_KEYS.VOICE) ?? 'null'
    )
    expect(selected).toMatchObject({
      model: 'speech-2.8-turbo',
      voiceId: '753684223640958',
      provider: 'minimax',
      voiceProvider: 'minimax',
      settings: { speed: 1.1, pitch: 3, vol: 1.2 },
    })
    queryClient.clear()
  })
})

function textInputForSpeech() {
  return screen.getByPlaceholderText('Enter the text you want to hear...')
}
