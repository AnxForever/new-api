/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { describe, expect, test } from 'vitest'

import {
  OFFICIAL_VOICE_GROUP,
  preferredSpeechGroup,
  THIRD_PARTY_VOICE_GROUP,
} from '../voice-model-options'

describe('preferredSpeechGroup', () => {
  test('returns the official group even when the server lists it last', () => {
    const groups = [
      { value: '对话' },
      { value: THIRD_PARTY_VOICE_GROUP },
      { value: OFFICIAL_VOICE_GROUP },
    ]

    expect(preferredSpeechGroup(groups)).toBe(OFFICIAL_VOICE_GROUP)
  })

  test('ignores list order and never loses to the free group by position', () => {
    const groups = [
      { value: THIRD_PARTY_VOICE_GROUP },
      { value: '语音-克隆' },
      { value: OFFICIAL_VOICE_GROUP },
    ]

    expect(preferredSpeechGroup(groups)).toBe(OFFICIAL_VOICE_GROUP)
  })

  test('falls back to the third-party group when the official one is absent', () => {
    const groups = [{ value: '对话' }, { value: THIRD_PARTY_VOICE_GROUP }]

    expect(preferredSpeechGroup(groups)).toBe(THIRD_PARTY_VOICE_GROUP)
  })

  test('falls back to the first group when neither speech group is offered', () => {
    const groups = [{ value: '对话' }, { value: '生图' }]

    expect(preferredSpeechGroup(groups)).toBe('对话')
  })

  test('returns undefined for an empty group list', () => {
    expect(preferredSpeechGroup([])).toBeUndefined()
  })

  test('returns the group value, not the group object', () => {
    const groups = [{ value: OFFICIAL_VOICE_GROUP, label: '官方语音' }]

    expect(preferredSpeechGroup(groups)).toBe(OFFICIAL_VOICE_GROUP)
  })
})
