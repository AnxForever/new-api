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
  applyPronunciations,
  normalizePronunciationRules,
  segmentSpeechText,
} from './speech-segments'

describe('applyPronunciations', () => {
  test('replaces every literal occurrence', () => {
    expect(
      applyPronunciations('GPT and GPT-4', [
        { from: 'GPT', to: 'G P T' },
        { from: 'GPT-4', to: 'G P T four' },
      ])
    ).toBe('G P T and G P T four')
  })

  test('ignores blank replacement sources', () => {
    expect(applyPronunciations('hello', [{ from: ' ', to: 'x' }])).toBe('hello')
  })
})

describe('normalizePronunciationRules', () => {
  test('trims fields and drops empty sources', () => {
    expect(
      normalizePronunciationRules([
        { from: ' AI ', to: ' A I ' },
        { from: '   ', to: 'x' },
        { from: '', to: '' },
        null,
      ])
    ).toEqual([{ from: 'AI', to: 'A I' }])
  })

  test('caps the rule count', () => {
    const rules = Array.from({ length: 50 }, (_, index) => ({
      from: `w${index}`,
      to: `x${index}`,
    }))
    expect(normalizePronunciationRules(rules)).toHaveLength(30)
  })
})

describe('segmentSpeechText', () => {
  test('packs sentences without exceeding the limit', () => {
    const text = '第一句话。第二句话！第三句话？第四句话。'
    const segments = segmentSpeechText(text, 10, 'auto')
    expect(segments.length).toBeGreaterThan(1)
    for (const segment of segments) {
      expect(segment.length).toBeLessThanOrEqual(10)
    }
    expect(segments.join('').replaceAll(/\s+/g, '')).toBe(
      text.replaceAll(/\s+/g, '')
    )
  })

  test('does not merge separate paragraphs', () => {
    const segments = segmentSpeechText('第一段。\n\n第二段。', 1000, 'auto')
    expect(segments).toEqual(['第一段。', '第二段。'])
  })

  test('line mode keeps one non-empty line per segment', () => {
    const segments = segmentSpeechText('第一行\n第二行\n\n第三行', 1000, 'line')
    expect(segments).toEqual(['第一行', '第二行', '第三行'])
  })

  test('hard-splits a single overlong sentence', () => {
    const text = 'a'.repeat(45)
    const segments = segmentSpeechText(text, 20, 'auto')
    expect(segments).toEqual(['a'.repeat(20), 'a'.repeat(20), 'a'.repeat(5)])
  })

  test('prefers a word boundary when splitting Latin text', () => {
    const text = 'word '.repeat(20).trim()
    const segments = segmentSpeechText(text, 20, 'auto')
    for (const segment of segments) {
      expect(segment.length).toBeLessThanOrEqual(20)
      expect(segment.startsWith('word')).toBe(true)
    }
  })

  test('returns no segments for blank input', () => {
    expect(segmentSpeechText('   \n\n ', 1000)).toEqual([])
  })
})
