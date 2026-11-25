/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.
*/
import { beforeEach, describe, expect, test, vi } from 'vitest'

import { getVoiceAccountHealth } from '../api'

const { get } = vi.hoisted(() => ({ get: vi.fn() }))

vi.mock('@/lib/api', () => ({
  api: { get },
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
