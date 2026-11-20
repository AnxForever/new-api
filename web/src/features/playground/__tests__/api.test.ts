/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.
*/
import i18next from 'i18next'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest'

import zh from '@/i18n/locales/zh.json'

import { describeSpeechError, synthesizeSpeech } from '../api'
import { API_ENDPOINTS } from '../constants'

const { post } = vi.hoisted(() => ({ post: vi.fn() }))

vi.mock('@/lib/api', () => ({
  api: { post },
}))

describe('synthesizeSpeech', () => {
  beforeEach(() => {
    post.mockReset()
    post.mockResolvedValue({ data: new Blob(['audio']) })
  })

  test('sends the selected group in the payload so the channel routes there', async () => {
    await synthesizeSpeech(
      'eleven-v4',
      'hello',
      'voice-1',
      undefined,
      undefined,
      'elevenlabs',
      '语音'
    )

    expect(post).toHaveBeenCalledWith(
      API_ENDPOINTS.SPEECH,
      expect.objectContaining({
        model: 'eleven-v4',
        group: '语音',
        metadata: { provider: 'elevenlabs' },
      }),
      expect.objectContaining({ responseType: 'blob' })
    )
  })

  test('omits the group when the caller has none', async () => {
    await synthesizeSpeech('eleven-v4', 'hello', 'voice-1')

    expect(post.mock.calls[0][1]).not.toHaveProperty('group')
  })
})

describe('describeSpeechError', () => {
  beforeAll(async () => {
    i18next.addResourceBundle('zh', 'translation', zh.translation, true, true)
    await i18next.changeLanguage('zh')
  })
  afterAll(async () => {
    await i18next.changeLanguage('en')
  })

  const failed = (status: number, data: unknown) => ({
    response: { status, data },
  })
  const han = /[\u4e00-\u9fff]/

  test('keeps a message the server already wrote in Chinese', async () => {
    const message = '官方语音这会儿太忙了（ElevenLabs HTTP 429）'
    const blob = new Blob([JSON.stringify({ error: { message } })])
    expect(await describeSpeechError(failed(429, blob))).toBe(message)
  })

  test.each([
    [
      failed(502, new Blob(['{"error":{"message":"ElevenLabs HTTP 502"}}'])),
      'ElevenLabs',
    ],
    [failed(400, '{"message":"invalid voice settings blob"}'), 'blob'],
    [failed(502, '<html><title>502 Bad Gateway</title></html>'), 'Bad Gateway'],
    [failed(429, { error: 'Too Many Requests' }), 'Too Many'],
    [
      { code: 'ECONNABORTED', message: 'timeout of 180000ms exceeded' },
      'timeout',
    ],
    [{ message: 'Network Error' }, 'Network'],
  ])('never shows upstream English: %#', async (error, english) => {
    const text = await describeSpeechError(error)
    expect(text).toMatch(han)
    expect(text).not.toContain(english)
  })
})
