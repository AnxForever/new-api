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
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, test, vi } from 'vitest'

import { usePlaygroundVoice } from '@/features/playground/hooks/use-playground-voice'

import * as apiModule from '../../../api'
import { STORAGE_KEYS } from '../../../constants'
import type { Message, VoiceCatalog, VoiceOption } from '../../../types'
import { PlaygroundVoice } from '../playground-voice'

const messages: Message[] = []

const ownedClones: VoiceOption[] = [
  {
    voice_id: 'owned-clone-a',
    name: 'Owned clone A',
    labels: { language: 'Chinese (Mandarin)', gender: 'Male' },
    source: 'cloned',
    status: 'done',
    engine: 'official',
    visibility: 'private',
    owned_by_me: true,
    can_delete: true,
  },
  {
    voice_id: 'owned-clone-b',
    name: 'Owned clone B',
    labels: { language: 'English', gender: 'Female' },
    source: 'cloned',
    status: 'done',
    engine: 'official',
    visibility: 'public',
    owned_by_me: true,
    can_delete: true,
  },
]

const sharedClones: VoiceOption[] = Array.from(
  { length: 10 },
  (_, index): VoiceOption => ({
    voice_id: `shared-clone-${index + 1}`,
    name: `Shared clone ${index + 1}`,
    labels: { language: 'English', gender: 'Male' },
    source: 'cloned',
    status: 'done',
    engine: 'official',
    visibility: 'public',
    owned_by_me: false,
    can_delete: false,
  })
)

const catalog: VoiceCatalog = {
  voices: [
    {
      voice_id: 'eleven-selected-voice',
      name: 'My chosen ElevenLabs voice',
      labels: { gender: 'female', language: 'English' },
      source: 'preset',
      status: 'ready',
    },
    ...ownedClones,
    ...sharedClones,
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

async function findSearchBox() {
  return screen.findByPlaceholderText(
    'Search custom voices by name, language or gender'
  )
}

describe('Custom voices list', () => {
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
    vi.spyOn(apiModule, 'listVoiceGenerations').mockResolvedValue([])
  })

  test('folds shared clones to a preview until the reader asks for all', async () => {
    const user = userEvent.setup()
    const queryClient = renderVoiceStudio()

    expect(await screen.findByText('Your voices')).toBeInTheDocument()
    expect(await screen.findByText('Shared voices')).toBeInTheDocument()
    expect(await screen.findByText('Shared clone 6')).toBeInTheDocument()
    expect(screen.queryByText('Shared clone 7')).not.toBeInTheDocument()

    await user.click(
      await screen.findByRole('button', {
        name: 'Show all 10 shared voices',
      })
    )
    expect(await screen.findByText('Shared clone 10')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Show fewer shared voices' })
    ).toBeInTheDocument()

    queryClient.clear()
  })

  test('searching shows matching clones from both groups and hides the fold', async () => {
    const user = userEvent.setup()
    const queryClient = renderVoiceStudio()

    const search = await findSearchBox()
    await user.type(search, 'shared clone 10')

    expect(await screen.findByText('Shared clone 10')).toBeInTheDocument()
    expect(screen.queryByText('Shared clone 1')).not.toBeInTheDocument()
    expect(screen.queryByText('Owned clone A')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Show all 10 shared voices/ })
    ).not.toBeInTheDocument()

    queryClient.clear()
  })

  test('searching with no match explains the empty result', async () => {
    const user = userEvent.setup()
    const queryClient = renderVoiceStudio()

    const search = await findSearchBox()
    await user.type(search, 'no such voice')

    expect(
      await screen.findByText('No custom voice matches your search.')
    ).toBeInTheDocument()

    queryClient.clear()
  })
})
