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
import { useQuery } from '@tanstack/react-query'

import { getPricing } from '@/features/pricing/api'
import { QUOTA_TYPE_VALUES } from '@/features/pricing/constants'
import { isDynamicPricingModel } from '@/features/pricing/lib/dynamic-price'
import { resolveModelForGroup } from '@/features/pricing/lib/model-helpers'
import type { PricingData } from '@/features/pricing/types'
import { getCurrencyDisplay } from '@/lib/currency'

type SpeechCostInput = {
  model: string
  group: string
  /** Text as sent; the relay bills its Unicode code points, tags included. */
  text: string
  /** Separate speech requests the text is split into. */
  requests: number
}

/**
 * Estimate the USD cost of a speech request the way the relay settles it:
 * per-call price times the group ratio, or code points times the model ratio
 * times the group ratio. Returns null whenever the pricing table cannot say,
 * so the caller hides the hint instead of guessing.
 */
export function estimateSpeechCostUSD(
  pricing: PricingData | undefined,
  input: SpeechCostInput
): number | null {
  const base = pricing?.data?.find((item) => item.model_name === input.model)
  if (!base || !input.group) return null
  const groupRatio = pricing?.group_ratio?.[input.group]
  if (typeof groupRatio !== 'number' || !Number.isFinite(groupRatio)) {
    return null
  }
  const model = resolveModelForGroup(base, input.group)
  if (isDynamicPricingModel(model)) return null

  if (model.quota_type === QUOTA_TYPE_VALUES.REQUEST) {
    return (model.model_price ?? 0) * groupRatio * Math.max(input.requests, 1)
  }
  const characters = [...input.text].length
  const { quotaPerUnit } = getCurrencyDisplay().config
  return (characters * model.model_ratio * groupRatio) / quotaPerUnit
}

export function useSpeechPricing() {
  return useQuery({
    queryKey: ['playground', 'speech-pricing'],
    queryFn: getPricing,
    staleTime: 10 * 60_000,
    retry: false,
  }).data
}
