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
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'

import {
  listRelayVoices,
  synthesizeRelay,
  synthesizeRelayDialogue,
} from '../relay-api'

vi.mock('@/lib/api', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
  },
}))

beforeEach(() => {
  vi.mocked(api.get).mockReset()
  vi.mocked(api.post).mockReset()
})

describe('11labs relay workbench API', () => {
  it('lists voices with the New API token in the ElevenLabs header', async () => {
    vi.mocked(api.get).mockResolvedValue({
      data: { voices: [{ voice_id: 'voice123', name: 'Rachel' }] },
    })

    await expect(listRelayVoices('relay-token')).resolves.toEqual([
      { voice_id: 'voice123', name: 'Rachel' },
    ])
    expect(api.get).toHaveBeenCalledWith(
      '/v1/voices',
      expect.objectContaining({ headers: { 'xi-api-key': 'relay-token' } })
    )
  })

  it('synthesizes speech through the ElevenLabs-compatible facade', async () => {
    const audio = new Blob(['audio'], { type: 'audio/mpeg' })
    vi.mocked(api.post).mockResolvedValue({ data: audio })

    await expect(
      synthesizeRelay('relay-token', {
        voiceId: 'voice123',
        text: 'Hello',
        modelId: 'eleven_v4',
      })
    ).resolves.toBe(audio)
    expect(api.post).toHaveBeenCalledWith(
      '/v1/text-to-speech/voice123',
      {
        text: 'Hello',
        model_id: 'eleven_v4',
        voice_settings: undefined,
      },
      expect.objectContaining({
        headers: { 'xi-api-key': 'relay-token' },
        params: { output_format: 'mp3_44100_128' },
        responseType: 'blob',
      })
    )
  })

  it('surfaces a JSON audio error instead of returning it as audio', async () => {
    vi.mocked(api.post).mockResolvedValue({
      data: new Blob([JSON.stringify({ message: '额度不足' })], {
        type: 'application/json',
      }),
    })

    await expect(
      synthesizeRelayDialogue('relay-token', {
        turns: [{ text: 'Hello', voiceId: 'voice123' }],
      })
    ).rejects.toThrow('额度不足')
  })
})
