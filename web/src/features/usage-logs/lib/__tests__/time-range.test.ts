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

import { buildApiParams } from '../utils'

describe('usage log time range', () => {
  test('all-time omits timestamps so the backend is not re-capped to a default window', () => {
    const params = buildApiParams({
      page: 1,
      pageSize: 20,
      searchParams: { allTime: true },
      isAdmin: true,
    })
    expect(params.start_timestamp).toBeUndefined()
    expect(params.end_timestamp).toBeUndefined()
  })

  test('a missing range falls back to the last seven days', () => {
    const params = buildApiParams({
      page: 1,
      pageSize: 20,
      searchParams: {},
      isAdmin: true,
    })
    expect(typeof params.start_timestamp).toBe('number')
    expect(typeof params.end_timestamp).toBe('number')
    const span = (params.end_timestamp ?? 0) - (params.start_timestamp ?? 0)
    expect(span).toBeGreaterThan(6 * 24 * 60 * 60)
  })

  test('explicit timestamps are preserved', () => {
    const params = buildApiParams({
      page: 1,
      pageSize: 20,
      searchParams: {
        startTime: 1_700_000_000_000,
        endTime: 1_700_100_000_000,
      },
      isAdmin: true,
    })
    expect(params.start_timestamp).toBe(1_700_000_000)
    expect(params.end_timestamp).toBe(1_700_100_000)
  })
})
