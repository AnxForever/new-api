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
import type { TFunction } from 'i18next'
import { describe, expect, test } from 'vitest'

import { formatVoiceLabels, shortVoiceName } from './voice-library-labels'

// Identity translator: display keys double as the English copy.
const t = ((key: string) => key) as TFunction

describe('formatVoiceLabels', () => {
  test('maps upstream tokens to human labels', () => {
    expect(
      formatVoiceLabels(
        {
          gender: 'female',
          age: 'young',
          accent: 'american',
          language: 'english',
          use_case: 'narrative_story',
        },
        t
      )
    ).toBe('Female · Young · American accent · English · Narration')
  })

  test('normalizes separators and casing', () => {
    expect(
      formatVoiceLabels({ age: 'Middle-Aged', accent: 'new zealand' }, t)
    ).toBe('Middle-aged · New Zealand accent')
  })

  test('drops free-text accent and use-case tags it cannot translate', () => {
    expect(formatVoiceLabels({ use_case: 'asmr_calm' }, t)).toBe('')
    expect(
      formatVoiceLabels(
        { gender: 'female', accent: 'raspy late-night radio' },
        t
      )
    ).toBe('Female')
  })

  test('keeps Chinese tags and prettifies unknown genders and ages', () => {
    expect(formatVoiceLabels({ accent: '川渝' }, t)).toBe('川渝')
    expect(formatVoiceLabels({ age: 'teen_ager' }, t)).toBe('Teen Ager')
  })

  test('skips empty labels', () => {
    expect(formatVoiceLabels({}, t)).toBe('')
    expect(formatVoiceLabels(undefined, t)).toBe('')
  })
})

describe('shortVoiceName', () => {
  test.each([
    ['Danyu Zhao - Clear, Calm and Pleasant', 'Danyu Zhao'],
    ['Kuo Yu - Taiwan', 'Kuo Yu'],
    ['Heidi – Warm Calm Narrator', 'Heidi'],
    ['Nina', 'Nina'],
    ['Evan · 男声 · 温暖可信', 'Evan · 男声 · 温暖可信'],
    ['小雨 - 温柔女声', '小雨 - 温柔女声'],
    ['A - Deep voice', 'A - Deep voice'],
    ['Mary-Jane', 'Mary-Jane'],
  ])('%s -> %s', (input, expected) => {
    expect(shortVoiceName(input)).toBe(expected)
  })
})
