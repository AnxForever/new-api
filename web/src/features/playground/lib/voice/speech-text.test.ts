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

import { filterSpeechText, hasAudioTags, isSpeechFilter } from './speech-text'

const LINE =
  '*She leans in, whispering "nya"* "Good evening, senpai", she says.'

describe('filterSpeechText', () => {
  test('all keeps dialogue and prose', () => {
    expect(filterSpeechText(LINE, 'all')).toBe(LINE)
  })

  test('quotes only reads the quoted lines', () => {
    expect(filterSpeechText(LINE, 'quotes')).toBe('nya Good evening, senpai')
  })

  test('no-actions drops asterisk prose but keeps the rest', () => {
    expect(filterSpeechText(LINE, 'no-actions')).toBe(
      '"Good evening, senpai", she says.'
    )
  })

  test('quotes-no-actions combines both filters', () => {
    expect(filterSpeechText(LINE, 'quotes-no-actions')).toBe(
      'nya Good evening, senpai'
    )
  })

  test('understands curly and corner quotes', () => {
    expect(filterSpeechText('“走吧” 然后她说 「好」', 'quotes')).toBe('走吧 好')
  })

  test('preserves bold markdown while removing single-asterisk actions', () => {
    expect(filterSpeechText('**Important** *nods* line', 'no-actions')).toBe(
      '**Important** line'
    )
  })

  test('collapses whitespace and trims', () => {
    expect(filterSpeechText('  hello   world  ', 'all')).toBe('hello world')
  })

  test('returns an empty string when a reply has no dialogue', () => {
    expect(filterSpeechText('*She walks away.*', 'quotes')).toBe('')
  })
})

describe('isSpeechFilter', () => {
  test('accepts only known filters', () => {
    expect(isSpeechFilter('quotes')).toBe(true)
    expect(isSpeechFilter('quotes-no-actions')).toBe(true)
    expect(isSpeechFilter('dialogue')).toBe(false)
    expect(isSpeechFilter(undefined)).toBe(false)
  })
})

describe('hasAudioTags', () => {
  test('spots the delivery tags the official route understands', () => {
    expect(hasAudioTags('[laughs] 你好')).toBe(true)
    expect(hasAudioTags('well… [whispers] come closer')).toBe(true)
    expect(hasAudioTags('[clears throat] 我们开始吧')).toBe(true)
  })

  test('spots the Chinese aliases in every bracket style', () => {
    expect(hasAudioTags('【大笑】你好')).toBe(true)
    expect(hasAudioTags('（小声）别动')).toBe(true)
    expect(hasAudioTags('[低语]走吧')).toBe(true)
  })

  test('leaves speaker labels and stage directions as plain text', () => {
    // Chinese scripts bracket names constantly; refusing those as "tags"
    // would break ordinary narration.
    expect(hasAudioTags('[旁白] 夜色很深')).toBe(false)
    expect(hasAudioTags('【林晚】你是谁')).toBe(false)
    expect(hasAudioTags('他说（顿了一下）没事')).toBe(false)
    expect(hasAudioTags('价格 [1] 元')).toBe(false)
    expect(hasAudioTags('')).toBe(false)
  })

  test('only matches the bracket form, not bare words', () => {
    expect(hasAudioTags('laughs I am right here')).toBe(false)
  })
})
