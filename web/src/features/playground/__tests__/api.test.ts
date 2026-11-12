/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.
*/
import { beforeEach, describe, expect, test, vi } from 'vitest'

import { synthesizeSpeech } from '../api'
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
