/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.
*/
import { beforeEach, describe, expect, test, vi } from 'vitest'

import {
  completeDubbingUpload,
  createDialogue,
  createTranscription,
  createUserVoiceJob,
  createVoiceChanger,
  uploadDubbingChunk,
} from '../api'

const { post } = vi.hoisted(() => ({ post: vi.fn() }))

vi.mock('@/lib/api', () => ({
  api: { post },
}))

describe('createUserVoiceJob', () => {
  beforeEach(() => {
    post.mockReset()
  })

  test('uses the top-level task ID from the Vibi success receipt', async () => {
    post.mockResolvedValue({
      data: {
        task_id: 'local-task-123',
        status: 'pending',
        progress: 0,
        data: { kind: 'tts', model_id: 'eleven_multilingual_v2' },
      },
    })

    await expect(
      createUserVoiceJob('tts', { text: 'Hello' })
    ).resolves.toMatchObject({
      id: 'local-task-123',
      task_id: 'local-task-123',
      status: 'pending',
      progress: 0,
      kind: 'tts',
    })
  })

  test('supports a wrapped New API response with a task ID in data', async () => {
    post.mockResolvedValue({
      data: {
        success: true,
        data: { task_id: 'wrapped-task-456', status: 'pending', kind: 'stt' },
      },
    })

    await expect(
      createUserVoiceJob('stt', new FormData())
    ).resolves.toMatchObject({
      id: 'wrapped-task-456',
      task_id: 'wrapped-task-456',
      status: 'pending',
      kind: 'stt',
    })
  })

  test('prefers a top-level ID over an ID inside the response data', async () => {
    post.mockResolvedValue({
      data: {
        success: true,
        id: 'top-level-id',
        data: { task_id: 'nested-id', status: 'pending' },
      },
    })

    await expect(
      createUserVoiceJob('tts', { text: 'Hello' })
    ).resolves.toMatchObject({
      id: 'top-level-id',
    })
  })

  test('rejects an explicit failure even if it carries a task ID', async () => {
    post.mockResolvedValue({
      data: {
        success: false,
        task_id: 'must-not-be-treated-as-accepted',
        message: 'The task was rejected.',
      },
    })

    await expect(createUserVoiceJob('tts', { text: 'Hello' })).rejects.toThrow(
      'The task was rejected.'
    )
  })

  test('rejects a success-shaped response without a task ID', async () => {
    post.mockResolvedValue({
      data: {
        status: 'pending',
        progress: 0,
        data: { kind: 'tts', model_id: 'eleven_multilingual_v2' },
      },
    })

    await expect(createUserVoiceJob('tts', { text: 'Hello' })).rejects.toThrow(
      'The voice service did not return a task ID.'
    )
  })
})

// The proxy answers HTTP 200 with success:false when the upstream refuses a
// job, so each queue call has to inspect the body or it reports success for a
// task that was never created.
describe('queue calls surface a refused job', () => {
  beforeEach(() => {
    post.mockReset()
  })

  const refusal = {
    data: {
      success: false,
      message: '语音服务暂时出错（HTTP 503），请稍后再试',
    },
  }

  test('voice changer', async () => {
    post.mockResolvedValue(refusal)
    await expect(createVoiceChanger(new FormData())).rejects.toThrow('503')
  })

  test('transcription', async () => {
    post.mockResolvedValue(refusal)
    await expect(createTranscription(new FormData())).rejects.toThrow('503')
  })

  test('dialogue', async () => {
    post.mockResolvedValue(refusal)
    await expect(
      createDialogue({ text: 'A: hi', speakers: {} })
    ).rejects.toThrow('503')
  })

  test('dubbing completion', async () => {
    post.mockResolvedValue(refusal)
    await expect(completeDubbingUpload(new FormData())).rejects.toThrow('503')
  })

  test('dubbing chunk', async () => {
    post.mockResolvedValue(refusal)
    await expect(uploadDubbingChunk('up', 0, new Blob())).rejects.toThrow('503')
  })
})
