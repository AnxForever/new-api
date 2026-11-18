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
import { expect, test } from 'vitest'

import { getGroupFallback, isAudioModelName } from '../playground-option-utils'

// The speech channels list the vendor's own ids (bare and underscored) next to
// the site aliases, so the chat picker has to reject every spelling.
test('treats both speech spellings as audio, not chat', () => {
  for (const name of [
    'eleven',
    'eleven-v3',
    'eleven_v3',
    'eleven_flash_v2_5',
    'tts-1',
  ]) {
    expect(isAudioModelName(name)).toBe(true)
  }
  for (const name of ['gpt-5.6-sol', 'gemini-3.8-flash', '']) {
    expect(isAudioModelName(name)).toBe(false)
  }
})

const groups = ['Claude', 'Gemini', '对话', '生图', '语音'].map((value) => ({
  label: value,
  value,
  ratio: 1,
}))

test('keeps the current group while it still exists', () => {
  expect(getGroupFallback(groups, '语音', '对话')).toBeNull()
})

test('falls back to the signed-in user group when the saved group is gone', () => {
  expect(getGroupFallback(groups, 'default', '对话')).toBe('对话')
})

test('still honours a default group when one exists', () => {
  expect(getGroupFallback(groups, '', '')).toBe('Claude')
  const withDefault = [{ label: 'default', value: 'default', ratio: 1 }, ...groups]
  expect(getGroupFallback(withDefault, '', '')).toBe('default')
})

test('falls back to the first group when nothing else matches', () => {
  expect(getGroupFallback(groups, '', 'nope')).toBe('Claude')
})
