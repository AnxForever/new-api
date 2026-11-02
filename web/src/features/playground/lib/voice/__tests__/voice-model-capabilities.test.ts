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

import { getVoiceModelCapabilities } from '../voice-model-capabilities'

describe('getVoiceModelCapabilities', () => {
  test('v4 models only keep stability and similarity', () => {
    for (const model of ['eleven-v4', 'eleven-v4-turbo']) {
      expect(getVoiceModelCapabilities(model)).toEqual({
        style: false,
        speed: false,
        audioTags: true,
        latencyFirst: false,
      })
    }
  })

  test('v3 models support style, speed and audio tags', () => {
    expect(getVoiceModelCapabilities('eleven-v3')).toEqual({
      style: true,
      speed: true,
      audioTags: true,
      latencyFirst: false,
    })
  })

  test('flash and turbo trade expression for latency', () => {
    for (const model of ['eleven-flash-v2.5', 'eleven-turbo-v2.5']) {
      expect(getVoiceModelCapabilities(model)).toMatchObject({
        audioTags: false,
        latencyFirst: true,
      })
    }
  })

  test('multilingual v2 keeps style and speed', () => {
    expect(getVoiceModelCapabilities('eleven-multilingual-v2')).toEqual({
      style: true,
      speed: true,
      audioTags: false,
      latencyFirst: false,
    })
  })

  test('OpenAI aliases inherit the v4 behaviour', () => {
    expect(getVoiceModelCapabilities('tts-1')).toEqual({
      style: false,
      speed: false,
      audioTags: true,
      latencyFirst: false,
    })
  })
})
