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

import type { PricingData, PricingModel } from '@/features/pricing/types'

import { estimateSpeechCostUSD } from '../speech-cost'

function pricing(models: Partial<PricingModel>[]): PricingData {
  return {
    data: models.map((model) => ({
      model_name: 'eleven-v4',
      quota_type: 0,
      model_ratio: 0,
      model_price: 0,
      completion_ratio: 1,
      enable_groups: [],
      ...model,
    })),
    group_ratio: { '语音-官方': 0.83, '语音-第三方': 0 },
  } as unknown as PricingData
}

const input = {
  model: 'eleven-v4',
  group: '语音-官方',
  text: '早安呀[laughs]',
  requests: 1,
}

describe('estimateSpeechCostUSD', () => {
  test('bills code points, tags included, by model and group ratio', () => {
    const cost = estimateSpeechCostUSD(pricing([{ model_ratio: 25 }]), input)
    // 11 code points × 25 × 0.83 quota, at 500k quota per USD.
    expect(cost).toBeCloseTo((11 * 25 * 0.83) / 500_000, 10)
  })

  test('prices the 3x commercial model through its own ratio', () => {
    const data = pricing([
      { model_ratio: 25 },
      { model_name: 'eleven-v4-commercial', model_ratio: 75 },
    ])
    const plain = estimateSpeechCostUSD(data, input) ?? 0
    const commercial =
      estimateSpeechCostUSD(data, {
        ...input,
        model: 'eleven-v4-commercial',
      }) ?? 0
    expect(commercial).toBeCloseTo(plain * 3, 10)
  })

  test('charges a flat price per request', () => {
    const cost = estimateSpeechCostUSD(
      pricing([{ quota_type: 1, model_price: 0.01 }]),
      { ...input, requests: 3 }
    )
    expect(cost).toBeCloseTo(0.01 * 0.83 * 3, 10)
  })

  test('is free in a zero-ratio group', () => {
    expect(
      estimateSpeechCostUSD(pricing([{ model_ratio: 25 }]), {
        ...input,
        group: '语音-第三方',
      })
    ).toBe(0)
  })

  test('stays silent when the table cannot say', () => {
    const data = pricing([{ model_ratio: 25 }])
    expect(estimateSpeechCostUSD(undefined, input)).toBeNull()
    expect(
      estimateSpeechCostUSD(data, { ...input, model: 'eleven-v3' })
    ).toBeNull()
    expect(
      estimateSpeechCostUSD(data, { ...input, group: 'unknown' })
    ).toBeNull()
    expect(
      estimateSpeechCostUSD(
        pricing([
          {
            model_ratio: 25,
            billing_mode: 'tiered_expr',
            billing_expr: 'p * 2',
          },
        ]),
        input
      )
    ).toBeNull()
  })
})
