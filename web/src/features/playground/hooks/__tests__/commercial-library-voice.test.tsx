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
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'

import { usePlaygroundVoice } from '@/features/playground/hooks/use-playground-voice'
import type { ModelOption, VoiceLibraryItem } from '@/features/playground/types'

import * as apiModule from '../../api'

const group = '语音-官方'

const flatModel = { value: 'eleven-v4', label: 'v4' } as ModelOption
const commercialModel = {
  value: 'eleven-v4-commercial',
  label: 'v4 Commercial',
} as ModelOption

const commercialVoice: VoiceLibraryItem = {
  voice_id: 'paid-voice',
  name: 'Paid',
  provider: 'elevenlabs',
  official: true,
  commercial: true,
  commercial_rate: 3,
  commercial_model: 'eleven-v4-commercial',
}
const normalVoice: VoiceLibraryItem = {
  voice_id: 'normal-voice',
  name: 'Normal',
  provider: 'elevenlabs',
  official: true,
}

function createWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

function renderStudio(models: ModelOption[]) {
  return renderHook(
    () =>
      usePlaygroundVoice({
        group,
        messages: [],
        modelsByGroup: { [group]: models },
      }),
    { wrapper: createWrapper() }
  )
}

describe('commercial library voices', () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.spyOn(apiModule, 'getUserVoices').mockResolvedValue({ voices: [] })
    vi.spyOn(apiModule, 'listVoiceGenerations').mockResolvedValue([])
  })

  test('picking a commercial voice switches to the model that covers its rate', async () => {
    const { result } = renderStudio([flatModel, commercialModel])
    await waitFor(() => expect(result.current.models).toHaveLength(2))
    await waitFor(() => expect(result.current.config.model).toBe('eleven-v4'))

    act(() => result.current.selectLibraryVoice(commercialVoice))

    expect(result.current.config.model).toBe('eleven-v4-commercial')
    expect(result.current.config.voiceId).toBe('paid-voice')
    expect(result.current.config.provider).toBe('elevenlabs')
    expect(result.current.config.libraryVoice?.commercial).toBe(true)
  })

  test('leaving a commercial voice returns to a flat-price model', async () => {
    const { result } = renderStudio([flatModel, commercialModel])
    await waitFor(() => expect(result.current.models).toHaveLength(2))
    await waitFor(() => expect(result.current.config.model).toBe('eleven-v4'))

    act(() => result.current.selectLibraryVoice(commercialVoice))
    expect(result.current.config.model).toBe('eleven-v4-commercial')

    act(() => result.current.selectLibraryVoice(normalVoice))

    expect(result.current.config.model).toBe('eleven-v4')
    expect(result.current.config.voiceId).toBe('normal-voice')
  })

  test('switches even when the picker list has not caught up yet', async () => {
    const { result } = renderStudio([flatModel])
    await waitFor(() => expect(result.current.models).toHaveLength(1))
    await waitFor(() => expect(result.current.config.model).toBe('eleven-v4'))

    act(() => result.current.selectLibraryVoice(commercialVoice))

    // The voice names the model that prices its rate; the channel routes by
    // ability, so a stale picker list must not keep the flat price.
    expect(result.current.config.model).toBe('eleven-v4-commercial')
    expect(result.current.config.voiceId).toBe('paid-voice')
  })

  test('a saved commercial voice under a flat-price model is corrected on load', async () => {
    window.localStorage.setItem(
      'playground_voice',
      JSON.stringify({
        model: 'eleven-v4',
        voiceId: 'paid-voice',
        voiceProvider: 'elevenlabs',
        libraryVoice: commercialVoice,
      })
    )
    const { result } = renderStudio([flatModel])

    await waitFor(() =>
      expect(result.current.config.model).toBe('eleven-v4-commercial')
    )
    expect(result.current.config.libraryVoice?.commercial).toBe(true)
  })
})
