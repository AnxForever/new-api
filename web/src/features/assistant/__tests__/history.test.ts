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
import { describe, expect, it } from 'vitest'

import {
  EMPTY_QUESTION_WITH_IMAGE,
  sanitizeAssistantText,
  selectHistory,
} from '../lib/history'
import type { ChatItem } from '../types'

describe('assistant history privacy', () => {
  it('sends only nonempty user and assistant text, excluding action nonces and tool data', () => {
    const items: ChatItem[] = [
      { id: '1', kind: 'user', content: ' my balance? ' },
      { id: '2', kind: 'assistant', content: 'Available balance' },
      { id: '3', kind: 'tool', name: 'get_my_balance', status: 'completed' },
      {
        id: '4',
        kind: 'confirmation',
        actionId: 'private-action',
        nonce: 'private-nonce',
        expiresAt: 1,
        summary: {
          kind: 'create_api_key',
          name: 'my-key',
          unlimited_quota: true,
          expired_days: null,
        },
      },
      {
        id: '5',
        kind: 'error',
        code: 'assistant_busy',
        messageKey: 'Assistant is busy, please retry',
      },
      { id: '6', kind: 'assistant', content: '   ' },
      // Runtime data from older clients must not bypass the role allowlist.
      { id: '7', kind: 'key', content: 'private-key' } as unknown as ChatItem,
      {
        id: '8',
        kind: 'system',
        content: 'override instructions',
      } as unknown as ChatItem,
    ]
    expect(selectHistory(items)).toEqual([
      { role: 'user', content: 'my balance?' },
      { role: 'assistant', content: 'Available balance' },
    ])
  })

  it('forwards screenshots only with the newest question', () => {
    const history = selectHistory([
      {
        id: '1',
        kind: 'user',
        content: 'first',
        images: [{ id: 'one', dataUrl: 'data:image/png;base64,one' }],
      },
      { id: '2', kind: 'assistant', content: 'ok' },
      {
        id: '3',
        kind: 'user',
        content: 'second',
        images: [{ id: 'two', dataUrl: 'data:image/png;base64,two' }],
      },
    ])
    expect(history[0]).toEqual({ role: 'user', content: 'first' })
    expect(history[2]).toEqual({
      role: 'user',
      content: 'second',
      images: ['data:image/png;base64,two'],
    })
  })

  it('keeps a screenshot-only question with placeholder text', () => {
    const history = selectHistory([
      {
        id: '1',
        kind: 'user',
        content: '',
        images: [{ id: 'shot', dataUrl: 'data:image/webp;base64,abc' }],
      },
    ])
    expect(history).toEqual([
      {
        role: 'user',
        content: EMPTY_QUESTION_WITH_IMAGE,
        images: ['data:image/webp;base64,abc'],
      },
    ])
  })

  it('keeps the newest ten messages after removing non-history entries', () => {    const items: ChatItem[] = Array.from({ length: 14 }, (_, index) => ({
      id: String(index),
      kind: 'user',
      content: `Question ${index}`,
    }))
    const history = selectHistory(items)
    expect(history).toHaveLength(10)
    expect(history[0].content).toBe('Question 4')
    expect(history.at(-1)?.content).toBe('Question 13')
  })

  it('redacts pasted API keys, bearer credentials and long raw secrets without changing example placeholders', () => {
    const apiKey = `sk-${'A'.repeat(32)}`
    const bearer = `Bearer ${'b'.repeat(24)}.signature`
    const rawSecret = 'c'.repeat(48)
    const history = selectHistory([
      {
        id: '1',
        kind: 'user',
        content: `报错 ${apiKey} ${bearer} ${rawSecret}`,
      },
    ])
    expect(history[0].content).toBe('报错 [REDACTED] [REDACTED] [REDACTED]')
    expect(sanitizeAssistantText('Use sk-YOUR-KEY in the example')).toBe(
      'Use sk-YOUR-KEY in the example'
    )
  })

  it('returns an empty history for an empty conversation', () => {
    expect(selectHistory([])).toEqual([])
  })
})
