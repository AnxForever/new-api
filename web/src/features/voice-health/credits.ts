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
import type { VoiceAccountCredit } from './types'

/** How urgent an account's remaining allowance is, for colouring only. */
export type CreditLevel = 'ok' | 'warning' | 'danger' | 'unknown'

const WARNING_PERCENT = 30
const DANGER_PERCENT = 15

/**
 * Remaining share of the monthly allowance, in percent (0-100). Null when the
 * adapter could not read the account or reports no usable limit, so callers
 * never mistake an unknown allowance for an exhausted one.
 */
export function remainingPercent(account: VoiceAccountCredit): number | null {
  if (account.used == null || account.limit == null) return null
  if (account.limit <= 0) return null
  return ((account.limit - account.used) / account.limit) * 100
}

export function creditLevel(percent: number | null): CreditLevel {
  if (percent == null) return 'unknown'
  if (percent < DANGER_PERCENT) return 'danger'
  if (percent < WARNING_PERCENT) return 'warning'
  return 'ok'
}
