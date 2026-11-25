/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.
*/
import { describe, expect, test } from 'vitest'

import { creditLevel, remainingPercent } from '../credits'
import type { VoiceAccountCredit } from '../types'

function credit(overrides: Partial<VoiceAccountCredit>): VoiceAccountCredit {
  return {
    key_id: 'ab12cd34',
    available: true,
    resting: false,
    error: '',
    used: 0,
    limit: 100,
    remaining: 100,
    reset_unix: 0,
    ...overrides,
  }
}

describe('remainingPercent', () => {
  const cases: Array<[string, Partial<VoiceAccountCredit>, number | null]> = [
    ['half the allowance consumed', { used: 50, limit: 100 }, 50],
    ['nothing consumed', { used: 0, limit: 100 }, 100],
    ['more consumed than allowed', { used: 120, limit: 100 }, -20],
    ['a zero limit is unknown, not exhausted', { used: 0, limit: 0 }, null],
    ['a negative limit is unknown', { used: 0, limit: -5 }, null],
    ['a failed read has no used value', { used: null, limit: 100 }, null],
    ['a failed read has no limit', { used: 100, limit: null }, null],
  ]

  test.each(cases)('returns the remaining share when %s', (_, input, want) => {
    expect(remainingPercent(credit(input))).toBe(want)
  })
})

describe('creditLevel', () => {
  test.each([
    [100, 'ok'],
    [30, 'ok'],
    [29.9, 'warning'],
    [15, 'warning'],
    [14.9, 'danger'],
    [-20, 'danger'],
    [null, 'unknown'],
  ] as const)('maps %s%% to %s', (percent, want) => {
    expect(creditLevel(percent)).toBe(want)
  })
})
