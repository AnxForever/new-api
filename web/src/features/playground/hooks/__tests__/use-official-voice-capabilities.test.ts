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

import { officialVoiceFeatureSupported } from '../use-official-voice-capabilities'

describe('officialVoiceFeatureSupported', () => {
  test('Fish keeps speech and explicitly enabled Voice Design', () => {
    const catalog = {
      official_provider: 'fish',
      official_capabilities: { voice_design: true },
    }

    expect(officialVoiceFeatureSupported(catalog, 'voice_design')).toBe(true)
    for (const feature of [
      'music',
      'sound_generation',
      'audio_isolation',
      'voice_changer',
      'realtime_stt',
    ] as const) {
      expect(officialVoiceFeatureSupported(catalog, feature)).toBe(false)
    }
  })

  test('an explicit capability flag also hides a tool for another provider', () => {
    expect(
      officialVoiceFeatureSupported(
        {
          official_provider: 'other',
          official_capabilities: { music: false },
        },
        'music'
      )
    ).toBe(false)
  })

  test('legacy ElevenLabs catalogs keep their tools available', () => {
    expect(officialVoiceFeatureSupported(undefined, 'audio_isolation')).toBe(
      true
    )
    expect(
      officialVoiceFeatureSupported(
        { official_provider: 'elevenlabs', official_capabilities: {} },
        'voice_design'
      )
    ).toBe(true)
  })
})
