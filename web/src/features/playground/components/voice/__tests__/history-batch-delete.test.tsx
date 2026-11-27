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
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, test, vi } from 'vitest'

import { usePlaygroundVoice } from '@/features/playground/hooks/use-playground-voice'

import * as apiModule from '../../../api'
import { STORAGE_KEYS } from '../../../constants'
import type { Message, VoiceCatalog } from '../../../types'
import { PlaygroundVoice } from '../playground-voice'

const messages: Message[] = []

const catalog: VoiceCatalog = {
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

const records = [
  {
    id: 'clip-newest',
    text: 'Newest clip text',
    model: 'eleven-v4',
    voice_id: 'eleven-selected-voice',
    voice_name: 'My chosen ElevenLabs voice',
    segment_index: 0,
    segment_total: 0,
    size_bytes: 100,
    created_at: 3,
  },
  {
    id: 'clip-second',
    text: 'Second clip text',
    model: 'eleven-v4',
    voice_id: 'eleven-selected-voice',
    voice_name: 'My chosen ElevenLabs voice',
    segment_index: 0,
    segment_total: 0,
    size_bytes: 100,
    created_at: 2,
  },
  {
    id: 'clip-third',
    text: 'Third clip text',
    model: 'eleven-v4',
    voice_id: 'eleven-selected-voice',
    voice_name: 'My chosen ElevenLabs voice',
    segment_index: 0,
    segment_total: 0,
    size_bytes: 100,
    created_at: 1,
  },
]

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

function renderVoiceStudio() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={queryClient}>
      <VoiceProviderHarness />
    </QueryClientProvider>
  )
  return queryClient
}

describe('History batch delete', () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.localStorage.setItem(STORAGE_KEYS.VOICE, JSON.stringify(savedConfig))
    vi.spyOn(apiModule, 'getUserModels').mockResolvedValue([
      { value: 'eleven-v4', label: 'v4' },
    ])
    vi.spyOn(apiModule, 'getUserVoices').mockResolvedValue(catalog)
    vi.spyOn(apiModule, 'getUserVoiceLibrary').mockResolvedValue({
      voices: [],
      page: 0,
      has_more: false,
      source: 'minimax',
    })
    vi.spyOn(apiModule, 'listVoiceGenerations').mockResolvedValue(records)
  })

  test('selecting clips and confirming removes every selected record', async () => {
    const user = userEvent.setup()
    const deleteSpy = vi
      .spyOn(apiModule, 'deleteVoiceGeneration')
      .mockResolvedValue(undefined)
    const queryClient = renderVoiceStudio()

    expect(await screen.findByText('Second clip text')).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: 'Select' }))

    const checkboxes = await screen.findAllByRole('checkbox')
    expect(checkboxes).toHaveLength(2)
    await user.click(checkboxes[0])
    await user.click(checkboxes[1])
    expect(screen.getByText('2 selected')).toBeInTheDocument()

    await user.click(
      screen.getByRole('button', { name: 'Delete selected' })
    )
    const dialog = await screen.findByRole('alertdialog')
    expect(
      within(dialog).getByText('Delete 2 clips?')
    ).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(screen.queryByText('Second clip text')).not.toBeInTheDocument()
      expect(screen.queryByText('Third clip text')).not.toBeInTheDocument()
    })
    expect(deleteSpy).toHaveBeenCalledWith('clip-second')
    expect(deleteSpy).toHaveBeenCalledWith('clip-third')
    expect(deleteSpy).toHaveBeenCalledTimes(2)

    queryClient.clear()
  })

  test('select all and clear selection update the header count', async () => {
    const user = userEvent.setup()
    const queryClient = renderVoiceStudio()

    await screen.findByText('Second clip text')
    await user.click(await screen.findByRole('button', { name: 'Select' }))
    await user.click(await screen.findByRole('button', { name: 'Select all' }))
    expect(await screen.findByText('2 selected')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(await screen.findByText('0 selected')).toBeInTheDocument()

    queryClient.clear()
  })
})
