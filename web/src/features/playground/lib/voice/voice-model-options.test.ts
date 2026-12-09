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
import { describe, expect, test } from 'vitest'

import {
  describeVoiceModel,
  getVoiceProviderForModel,
  getVoiceProviderForVoice,
  getVoiceProviders,
  getVoiceRouteFamily,
  getVoiceSpeedRange,
  getVoiceUpstreamProvider,
  groupVoiceModels,
  librarySourcesForProvider,
  providerForVoice,
  switchVoiceProvider,
  voiceProvidersMatch,
} from './voice-model-options'

describe('voice provider identity', () => {
  test('keeps official route membership separate from the upstream provider', () => {
    expect(getVoiceRouteFamily('official')).toBe('official')
    expect(getVoiceRouteFamily('fish')).toBe('official')
    expect(getVoiceRouteFamily('elevenlabs')).toBe('official')
    expect(getVoiceRouteFamily('minimax')).toBe('minimax')
    expect(getVoiceRouteFamily('capcut')).toBe('capcut')
    expect(getVoiceRouteFamily('unknown')).toBeUndefined()
    expect(getVoiceUpstreamProvider('fish')).toBe('fish')
    expect(getVoiceUpstreamProvider('elevenlabs')).toBe('elevenlabs')
    expect(getVoiceUpstreamProvider('official')).toBeUndefined()
    expect(getVoiceUpstreamProvider('minimax')).toBeUndefined()
  })

  test('accepts Fish voices wherever the official or ElevenLabs route is selected', () => {
    expect(voiceProvidersMatch('official', 'fish')).toBe(true)
    expect(voiceProvidersMatch('elevenlabs', 'fish')).toBe(true)
    expect(voiceProvidersMatch('fish', 'elevenlabs')).toBe(true)
    expect(voiceProvidersMatch('elevenlabs', 'elevenlabs')).toBe(true)
    expect(voiceProvidersMatch('minimax', 'minimax')).toBe(true)
    expect(voiceProvidersMatch('capcut', 'capcut')).toBe(true)
  })

  test('keeps the official route separate from MiniMax and CapCut', () => {
    expect(voiceProvidersMatch('official', 'minimax')).toBe(false)
    expect(voiceProvidersMatch('elevenlabs', 'capcut')).toBe(false)
    expect(voiceProvidersMatch('minimax', 'fish')).toBe(false)
    expect(voiceProvidersMatch('capcut', 'fish')).toBe(false)
    expect(voiceProvidersMatch('minimax', 'capcut')).toBe(false)
  })

  test('does not match missing or unknown provider identities', () => {
    expect(voiceProvidersMatch('elevenlabs', undefined)).toBe(false)
    expect(voiceProvidersMatch(undefined, 'fish')).toBe(false)
    expect(voiceProvidersMatch(undefined, undefined)).toBe(false)
    expect(voiceProvidersMatch('unknown', 'unknown')).toBe(true)
    expect(voiceProvidersMatch('elevenlabs', 'unknown')).toBe(false)
  })

  test('normalizes Fish voice selection without guessing from its ID', () => {
    const voice = {
      voice_id: '7536aef0-fc98-493c-a511-f832fa47e6c6',
      source: 'cloned',
      provider: 'fish',
    }
    expect(getVoiceProviderForVoice(voice, 'minimax')).toBe('elevenlabs')
    expect(providerForVoice(voice)).toBe('elevenlabs')
  })
})

describe('describeVoiceModel', () => {
  test('uses friendly labels for known channel models', () => {
    expect(describeVoiceModel('eleven-flash-v2.5')).toMatchObject({
      label: 'Flash v2.5',
      tier: 'recommended',
    })
    expect(describeVoiceModel('eleven-v4-turbo')).toMatchObject({
      label: 'v4 Turbo',
      tier: 'value',
    })
    expect(describeVoiceModel('speech-2.8-hd')).toMatchObject({
      label: 'Speech 2.8 HD',
      tier: 'standard',
    })
    expect(describeVoiceModel('speech-2.5-turbo-preview')).toMatchObject({
      label: 'Speech 2.5 Turbo Preview',
      tier: 'preview',
    })
  })

  test('falls back to the raw id for unknown models', () => {
    expect(describeVoiceModel('custom-tts')).toEqual({
      value: 'custom-tts',
      label: 'custom-tts',
      description: '',
      tier: 'other',
    })
  })
})

describe('groupVoiceModels', () => {
  test('orders by tier and keeps the API order inside a tier', () => {
    const groups = groupVoiceModels([
      { value: 'eleven-v4' },
      { value: 'eleven-flash-v2.5' },
      { value: 'tts-1' },
      { value: 'eleven-v3' },
      { value: 'eleven-v4-turbo' },
      { value: 'custom-tts' },
    ])

    expect(groups.map((group) => group.tier)).toEqual([
      'recommended',
      'standard',
      'value',
      'compat',
      'other',
    ])
    expect(groups[1].items.map((item) => item.value)).toEqual([
      'eleven-v4',
      'eleven-v3',
    ])
    expect(groups[4].items.map((item) => item.value)).toEqual(['custom-tts'])
  })

  test('drops empty tiers', () => {
    expect(groupVoiceModels([{ value: 'eleven-flash-v2.5' }])).toHaveLength(1)
  })

  test('orders returned MiniMax models without inventing unavailable IDs', () => {
    expect(
      groupVoiceModels([
        { value: 'speech-2.8-hd' },
        { value: 'speech-2.8-turbo' },
      ])
        .flatMap((group) => group.items)
        .map((model) => model.value)
    ).toEqual(['speech-2.8-hd', 'speech-2.8-turbo'])
  })

  test('shows only live models from the chosen provider', () => {
    const models = [
      { value: 'eleven-flash-v2.5' },
      { value: 'speech-2.8-hd' },
      { value: 'capcut' },
    ]

    expect(
      groupVoiceModels(models, 'minimax')
        .flatMap((group) => group.items)
        .map((item) => item.value)
    ).toEqual(['speech-2.8-hd'])
  })
})

describe('speech provider and persisted selection', () => {
  test('classifies only providers known to the voice studio', () => {
    expect(getVoiceProviderForModel('speech-2.8-hd')).toBe('minimax')
    expect(getVoiceProviderForModel('capcut')).toBe('capcut')
    expect(getVoiceProviderForModel('tts-1')).toBe('elevenlabs')
    expect(getVoiceProviderForModel('vendor-specific-audio')).toBeUndefined()
  })

  test('uses backend-supported speed ranges without changing saved settings', () => {
    expect(getVoiceSpeedRange('elevenlabs')).toEqual({ min: 0.7, max: 1.2 })
    expect(getVoiceSpeedRange('minimax')).toEqual({ min: 0.5, max: 2 })
    expect(getVoiceSpeedRange('capcut')).toEqual({ min: 0.5, max: 2 })
    expect(getVoiceSpeedRange(undefined)).toEqual({ min: 0.7, max: 1.2 })
  })

  test('offers only providers in the server model response', () => {
    expect(
      getVoiceProviders([{ value: 'speech-2.8-hd' }, { value: 'tts-1' }])
    ).toEqual(['elevenlabs', 'minimax'])
  })

  test('preserves existing voice and settings while changing provider model', () => {
    const config = {
      model: 'eleven-v4',
      voiceId: 'existing-voice',
      voiceProvider: 'elevenlabs',
      settings: { speed: 1.1, pitch: 2 },
    }

    expect(
      switchVoiceProvider(
        config,
        [{ value: 'speech-2.8-hd' }, { value: 'speech-2.8-turbo' }],
        'minimax'
      )
    ).toEqual({
      ...config,
      model: 'speech-2.8-turbo',
      provider: 'minimax',
    })
    expect(switchVoiceProvider(config, [], 'capcut')).toBe(config)
  })

  test('uses a voice provider marker or clone ID to detect a mismatch', () => {
    expect(
      getVoiceProviderForVoice({
        voice_id: 'voice-id',
        source: 'library',
        provider: 'minimax',
      })
    ).toBe('minimax')
    expect(
      getVoiceProviderForVoice({
        voice_id: '7536aef0-fc98-493c-a511-f832fa47e6c6',
        source: 'cloned',
      })
    ).toBe('minimax')
    expect(
      getVoiceProviderForVoice(
        { voice_id: 'old-voice-id', source: 'library' },
        'elevenlabs'
      )
    ).toBe('elevenlabs')
  })

  test('limits library tabs to voices the selected provider can use', () => {
    expect(librarySourcesForProvider('elevenlabs')).toEqual([
      'official',
      'shared',
      'catalog',
    ])
    expect(librarySourcesForProvider('minimax')).toEqual(['minimax'])
    expect(librarySourcesForProvider('capcut')).toEqual(['capcut'])
  })

  test('provider changes use an available default and keep saved voice settings', () => {
    const saved = {
      model: 'eleven-v4',
      voiceId: 'voice-owned-by-this-user',
      voiceProvider: 'elevenlabs',
      autoSpeak: true,
      text: 'Unsubmitted local text',
      libraryVoice: {
        voice_id: 'voice-owned-by-this-user',
        name: 'My saved ElevenLabs library voice',
        provider: 'elevenlabs',
        source: 'library',
      },
      settings: { speed: 1.1, pitch: 2, vol: 0.9 },
    }
    expect(
      switchVoiceProvider(
        saved,
        [{ value: 'speech-2.8-hd' }, { value: 'speech-2.8-turbo' }],
        'minimax'
      )
    ).toEqual({
      ...saved,
      model: 'speech-2.8-turbo',
      provider: 'minimax',
    })
  })
})
