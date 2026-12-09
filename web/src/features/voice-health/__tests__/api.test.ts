/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.
*/
import { beforeEach, describe, expect, test, vi } from 'vitest'

import {
  createVoiceMirror,
  getVoiceAccountHealth,
  getVoiceMirrorReport,
  removeVoiceMirror,
} from '../api'

const { get, post, del } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  del: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  api: { get, post, delete: del },
}))

describe('getVoiceAccountHealth', () => {
  beforeEach(() => {
    get.mockReset()
  })

  test('reads the admin voice account endpoint', async () => {
    get.mockResolvedValue({ data: { success: true, data: {} } })

    await getVoiceAccountHealth()

    expect(get).toHaveBeenCalledWith('/api/user/voice-tools/account')
  })

  test('unwraps the success envelope and keeps unreadable credits null', async () => {
    get.mockResolvedValue({
      data: {
        success: true,
        data: {
          checked_at: 1764000000,
          health: { ok: true, detail: '' },
          pool: { total: 2, available: 1, resting: 1 },
          reserve: 2000,
          accounts: [
            {
              key_id: 'ab12cd34',
              available: true,
              resting: false,
              error: '',
              used: 123456,
              limit: 500000,
              remaining: 376544,
              reset_unix: 1797243291,
            },
            {
              key_id: 'ef56gh78',
              available: false,
              resting: true,
              error: '',
              used: null,
              limit: null,
              remaining: null,
              reset_unix: 0,
            },
          ],
        },
      },
    })

    const report = await getVoiceAccountHealth()

    expect(report.checked_at).toBe(1764000000)
    expect(report.pool).toEqual({ total: 2, available: 1, resting: 1 })
    expect(report.reserve).toBe(2000)
    expect(report.accounts[0]).toEqual({
      key_id: 'ab12cd34',
      available: true,
      resting: false,
      error: '',
      used: 123456,
      limit: 500000,
      remaining: 376544,
      reset_unix: 1797243291,
    })
    expect(report.accounts[1]).toEqual({
      key_id: 'ef56gh78',
      available: false,
      resting: true,
      error: '',
      used: null,
      limit: null,
      remaining: null,
      reset_unix: 0,
    })
  })

  test('keeps Fish provider and shared-pool clone status without keys', async () => {
    get.mockResolvedValue({
      data: {
        success: true,
        data: {
          provider: 'fish',
          clone_count: 7,
          health: { ok: true, detail: 'fish ready' },
          accounts: [
            {
              account_id: 'pool-a',
              label: 'Pool A',
              state: 'active',
              clones: 7,
            },
          ],
        },
      },
    })

    const report = await getVoiceAccountHealth()

    expect(report.provider).toBe('fish')
    expect(report.clone_count).toBe(7)
    expect(report.accounts[0]).toMatchObject({
      key_id: 'pool-a',
      account_id: 'pool-a',
      state: 'active',
      clones: 7,
    })
  })

  test('defaults a missing pool and account list', async () => {
    get.mockResolvedValue({ data: { success: true, data: {} } })

    await expect(getVoiceAccountHealth()).resolves.toEqual({
      checked_at: 0,
      health: { ok: false, detail: '' },
      pool: { total: 0, available: 0, resting: 0 },
      reserve: 0,
      accounts: [],
    })
  })

  test('surfaces the server reason for a failed response', async () => {
    get.mockResolvedValue({
      data: { success: false, message: '查询语音渠道失败: no channel' },
    })

    await expect(getVoiceAccountHealth()).rejects.toThrow(
      '查询语音渠道失败: no channel'
    )
  })
})

describe('getVoiceMirrorReport', () => {
  beforeEach(() => {
    get.mockReset()
  })

  test('reads the admin mirror endpoint and keeps every field', async () => {
    get.mockResolvedValue({
      data: {
        success: true,
        data: {
          accounts: [{ key_id: 'ab12cd34', remaining: 99123 }],
          voices: [
            {
              voice_id: 'site-1',
              name: 'Site',
              category: 'cloned',
              holder: 'ab12cd34',
              mirrorable: true,
              mirrored: ['cd34ef56'],
            },
          ],
          official_error: '官方语音列表读取失败',
        },
      },
    })

    const report = await getVoiceMirrorReport()

    expect(get).toHaveBeenCalledWith(
      '/api/user/voice-tools/official-voices/mirrors'
    )
    expect(report.accounts).toEqual([{ key_id: 'ab12cd34', remaining: 99123 }])
    expect(report.voices[0]).toEqual({
      voice_id: 'site-1',
      name: 'Site',
      category: 'cloned',
      holder: 'ab12cd34',
      mirrorable: true,
      mirrored: ['cd34ef56'],
    })
    expect(report.official_error).toBe('官方语音列表读取失败')
  })

  test('defaults a missing list and an unreadable balance', async () => {
    get.mockResolvedValue({
      data: {
        success: true,
        data: { accounts: [{ key_id: 'ab12cd34', remaining: null }] },
      },
    })

    await expect(getVoiceMirrorReport()).resolves.toEqual({
      accounts: [{ key_id: 'ab12cd34', remaining: null }],
      voices: [],
      official_error: '',
    })
  })
})

describe('createVoiceMirror', () => {
  beforeEach(() => {
    post.mockReset()
  })

  test('posts the voice id and reports the new copy', async () => {
    post.mockResolvedValue({
      data: {
        success: true,
        data: {
          voice_id: 'site-1',
          mirrored: true,
          mirror_voice_id: 'copy-b1',
          key_id: 'cd34ef56',
        },
      },
    })

    const result = await createVoiceMirror('site-1')

    expect(post).toHaveBeenCalledWith(
      '/api/user/voice-tools/official-voices/mirrors',
      { voice_id: 'site-1' }
    )
    expect(result).toEqual({
      voice_id: 'site-1',
      mirrored: true,
      mirror_voice_id: 'copy-b1',
      key_id: 'cd34ef56',
    })
  })

  test('keeps the reason when no account could take a copy', async () => {
    post.mockResolvedValue({
      data: {
        success: true,
        data: {
          voice_id: 'site-1',
          mirrored: false,
          reason: '另一个账号没有空闲音色位',
        },
      },
    })

    const result = await createVoiceMirror('site-1')

    expect(result.mirrored).toBe(false)
    expect(result.reason).toBe('另一个账号没有空闲音色位')
  })

  test('surfaces the server reason for a failed response', async () => {
    post.mockResolvedValue({
      data: { success: false, message: '官方语音服务请求失败' },
    })

    await expect(createVoiceMirror('site-1')).rejects.toThrow(
      '官方语音服务请求失败'
    )
  })
})

describe('removeVoiceMirror', () => {
  beforeEach(() => {
    del.mockReset()
  })

  test('deletes by escaped voice id and returns the removed accounts', async () => {
    del.mockResolvedValue({
      data: {
        success: true,
        data: { voice_id: 'site-1', removed: ['cd34ef56'] },
      },
    })

    const result = await removeVoiceMirror('site-1')

    expect(del).toHaveBeenCalledWith(
      '/api/user/voice-tools/official-voices/mirrors/site-1'
    )
    expect(result).toEqual({ voice_id: 'site-1', removed: ['cd34ef56'] })
  })
})
