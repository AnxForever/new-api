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
  SMART_VOICE_GROUP,
  preferredSpeechGroup,
} from '../voice-model-options'

describe('preferredSpeechGroup', () => {
  test('returns the 语音-智能 group when the server offers it anywhere', () => {
    const groups = [
      { value: '对话' },
      { value: SMART_VOICE_GROUP },
      { value: OFFICIAL_VOICE_GROUP },
    ]

    expect(preferredSpeechGroup(groups)).toBe('语音-智能')
  })

  test('ignores list order and still returns 语音-智能 when the official group is first', () => {
    // Guards against reintroducing `speechGroups[0]`: the official group is
    // billed at the 1.0x official rate, so it must never win by position.
    const groups = [
      { value: OFFICIAL_VOICE_GROUP },
      { value: '语音-克隆' },
      { value: SMART_VOICE_GROUP },
    ]

    expect(preferredSpeechGroup(groups)).toBe('语音-智能')
    expect(preferredSpeechGroup(groups)).not.toBe(OFFICIAL_VOICE_GROUP)
  })

  test('falls back to the first group when 语音-智能 is absent', () => {
    const groups = [{ value: '对话' }, { value: OFFICIAL_VOICE_GROUP }]

    expect(preferredSpeechGroup(groups)).toBe('对话')
  })

  test('returns undefined for an empty group list', () => {
    expect(preferredSpeechGroup([])).toBeUndefined()
  })

  test('returns the group value, not the group object', () => {
    const groups = [{ value: SMART_VOICE_GROUP, label: '智能语音' }]

    expect(preferredSpeechGroup(groups)).toBe('语音-智能')
  })
})
