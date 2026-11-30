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
  COMMERCIAL_VOICE_MODEL,
  isCommercialVoiceModel,
  requiredVoiceModel,
} from '../voice-model-options'

const models = [
  { value: 'eleven-v3' },
  { value: 'eleven-v4' },
  { value: COMMERCIAL_VOICE_MODEL },
]

describe('requiredVoiceModel', () => {
  test('returns the commercial model a commercial voice names', () => {
    expect(
      requiredVoiceModel(
        { commercial: true, commercial_model: COMMERCIAL_VOICE_MODEL },
        models
      )
    ).toBe(COMMERCIAL_VOICE_MODEL)
  })

  test('returns undefined when the channel does not offer that model', () => {
    expect(
      requiredVoiceModel(
        { commercial: true, commercial_model: COMMERCIAL_VOICE_MODEL },
        [{ value: 'eleven-v4' }]
      )
    ).toBeUndefined()
  })

  test('does not switch for a voice without a commercial fee', () => {
    expect(requiredVoiceModel({}, models)).toBeUndefined()
    expect(
      requiredVoiceModel(
        { commercial: false, commercial_model: 'ignored' },
        models
      )
    ).toBeUndefined()
  })

  test('ignores a commercial flag that names no model', () => {
    expect(requiredVoiceModel({ commercial: true }, models)).toBeUndefined()
  })
})

describe('isCommercialVoiceModel', () => {
  test('recognizes the alias after trimming and case folding', () => {
    expect(isCommercialVoiceModel(' Eleven-V4-Commercial ')).toBe(true)
  })

  test('does not treat the flat-price v4 as commercial', () => {
    expect(isCommercialVoiceModel('eleven-v4')).toBe(false)
  })
})
