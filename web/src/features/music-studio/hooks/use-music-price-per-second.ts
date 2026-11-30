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
import { parseTaskTiersFromExpr } from '@/features/pricing/lib/billing-expr'
import type { PricingModel } from '@/features/pricing/types'

import { MUSIC_PRICING_MODEL } from '../constants'

/**
 * Read the per-second USD price of the billed music model out of the
 * published tiered billing expression. Returns null when the pricing table
 * does not describe the model, so callers can hide the estimate instead of
 * guessing a number.
 */
export function musicPricePerSecond(
  models: PricingModel[] | undefined
): number | null {
  const model = models?.find((item) => item.model_name === MUSIC_PRICING_MODEL)
  if (!model?.billing_expr) return null
  const tiers = parseTaskTiersFromExpr(
    model.billing_expr,
    model.billing_usage_schema ?? null
  )
  for (const tier of tiers) {
    const price = Number(tier.unitPrices?.seconds ?? 0)
    if (price > 0) return price
  }
  return null
}

export function useMusicPricePerSecond(): number | null {
  const query = useQuery({
    queryKey: ['music-studio-price-per-second'],
    queryFn: getPricing,
    staleTime: 10 * 60_000,
    retry: false,
    select: (data) => musicPricePerSecond(data?.data),
  })
  return query.data ?? null
}
