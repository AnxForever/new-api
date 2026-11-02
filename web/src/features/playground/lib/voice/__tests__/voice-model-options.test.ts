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

import { describeVoiceModel, groupVoiceModels } from '../voice-model-options'

describe('describeVoiceModel', () => {
  test('uses friendly labels for known channel models', () => {
    expect(describeVoiceModel('eleven-flash-v2.5')).toMatchObject({
      label: 'Flash v2.5',
      tier: 'recommended',
    })
    expect(describeVoiceModel('eleven-v4-turbo')).toMatchObject({
      label: 'v4 Turbo',
      tier: 'value',
    })
  })

  test('falls back to the raw id for unknown models', () => {
    expect(describeVoiceModel('custom-tts')).toEqual({
      value: 'custom-tts',
      label: 'custom-tts',
      description: '',
      tier: 'other',
    })
  })
})

describe('groupVoiceModels', () => {
  test('orders by tier and keeps the API order inside a tier', () => {
    const groups = groupVoiceModels([
      { value: 'eleven-v4' },
      { value: 'eleven-flash-v2.5' },
      { value: 'tts-1' },
      { value: 'eleven-v3' },
      { value: 'eleven-v4-turbo' },
      { value: 'custom-tts' },
    ])

    expect(groups.map((group) => group.tier)).toEqual([
      'recommended',
      'standard',
      'value',
      'compat',
      'other',
    ])
    expect(groups[1].items.map((item) => item.value)).toEqual([
      'eleven-v4',
      'eleven-v3',
    ])
    expect(groups[4].items.map((item) => item.value)).toEqual(['custom-tts'])
  })

  test('drops empty tiers', () => {
    expect(groupVoiceModels([{ value: 'eleven-flash-v2.5' }])).toHaveLength(1)
  })
})
