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
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'

import { usePlaygroundVoice } from '@/features/playground/hooks/use-playground-voice'
import { useSpeechGroups } from '@/features/playground/hooks/use-speech-groups'
import type {
  GroupOption,
  ModelOption,
  VoiceCatalog,
  VoiceOption,
} from '@/features/playground/types'

import * as apiModule from '../../api'

const audioModel: ModelOption = {
  value: 'eleven-v4',
  label: 'v4',
} as ModelOption

const groups: GroupOption[] = [
  { value: '语音-官方', label: '语音-官方', ratio: 1 } as GroupOption,
  { value: 'Claude', label: 'Claude', ratio: 1 } as GroupOption,
]

function createWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

describe('voice studio loading', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  // The probe already asks every group for its audio models. Handing that
  // answer to the voice hook is what keeps a studio visit down to one request
  // per group instead of two.
  test('the speech-group probe returns the models it fetched', async () => {
    vi.spyOn(apiModule, 'getUserModels').mockImplementation(
      async (group: string) => (group === '语音-官方' ? [audioModel] : [])
    )

    const { result } = renderHook(() => useSpeechGroups(groups), {
      wrapper: createWrapper(),
    })

    await waitFor(() => expect(result.current.groups).toHaveLength(1))
    expect(result.current.groups[0].value).toBe('语音-官方')
    expect(result.current.modelsByGroup['语音-官方']).toEqual([audioModel])
    expect(result.current.modelsByGroup.Claude).toBeUndefined()
  })

  test('a seeded group skips the duplicate audio-model request', async () => {
    const models = vi.spyOn(apiModule, 'getUserModels').mockResolvedValue([])
    vi.spyOn(apiModule, 'getUserVoices').mockResolvedValue({ voices: [] })
    vi.spyOn(apiModule, 'listVoiceGenerations').mockResolvedValue([])

    const { result } = renderHook(
      () =>
        usePlaygroundVoice({
          group: '语音-官方',
          messages: [],
          modelsByGroup: { '语音-官方': [audioModel] },
        }),
      { wrapper: createWrapper() }
    )

    await waitFor(() => expect(result.current.models).toEqual([audioModel]))
    expect(models).not.toHaveBeenCalled()
  })

  // The playground does not probe, so it must keep fetching on its own.
  test('without a seed the hook still loads its own models', async () => {
    const models = vi
      .spyOn(apiModule, 'getUserModels')
      .mockResolvedValue([audioModel])
    vi.spyOn(apiModule, 'getUserVoices').mockResolvedValue({ voices: [] })
    vi.spyOn(apiModule, 'listVoiceGenerations').mockResolvedValue([])

    const { result } = renderHook(
      () => usePlaygroundVoice({ group: 'default', messages: [] }),
      { wrapper: createWrapper() }
    )

    await waitFor(() => expect(result.current.models).toEqual([audioModel]))
    expect(models).toHaveBeenCalledWith('default', 'audio')
  })

  // An official clone and a Vibi preset each exist in exactly one group. If a
  // saved selection survived a group switch, the studio sent it anyway and the
  // request failed upstream with a 400 the caller could not act on.
  test('switching group replaces a voice the new group cannot speak', async () => {
    const officialClone: VoiceOption = {
      voice_id: 'official-clone',
      name: 'Clone',
      labels: {},
      source: 'cloned',
      status: 'done',
      official: true,
      engine: 'official',
    }
    const vibiPreset: VoiceOption = {
      voice_id: 'vibi-preset',
      name: 'Vibi',
      labels: {},
      source: 'preset',
      status: 'done',
    }
    const catalogs: Record<string, VoiceCatalog> = {
      '语音-官方': {
        voices: [officialClone],
        default_voice_id: 'official-clone',
      },
      '语音-第三方': { voices: [vibiPreset], default_voice_id: 'vibi-preset' },
    }
    window.localStorage.setItem(
      'playground_voice',
      JSON.stringify({
        model: 'eleven-v4',
        voiceId: 'official-clone',
        voiceProvider: 'elevenlabs',
      })
    )
    vi.spyOn(apiModule, 'getUserModels').mockResolvedValue([audioModel])
    vi.spyOn(apiModule, 'listVoiceGenerations').mockResolvedValue([])
    vi.spyOn(apiModule, 'getUserVoices').mockImplementation(
      async (_model: string, group: string) => catalogs[group]
    )

    const { result, rerender } = renderHook(
      ({ group }: { group: string }) =>
        usePlaygroundVoice({ group, messages: [], modelsByGroup: {} }),
      { wrapper: createWrapper(), initialProps: { group: '语音-官方' } }
    )

    await waitFor(() =>
      expect(result.current.config.voiceId).toBe('official-clone')
    )

    rerender({ group: '语音-第三方' })

    await waitFor(() =>
      expect(result.current.config.voiceId).toBe('vibi-preset')
    )
  })
})
