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
import type { TFunction } from 'i18next'

/** Raw finish reasons mapped to the literal English keys in the i18n catalog. */
export const TRANSCRIPT_FINISH_REASON_LABELS: Record<string, string> = {
  stop: 'Completed',
  error: 'Failed',
  support_cooldown: 'Human handoff',
  confirmation: 'Confirmation',
  tool_round_limit: 'Tool limit',
}

export function finishReasonLabel(reason: string, t: TFunction): string {
  return t(TRANSCRIPT_FINISH_REASON_LABELS[reason] ?? 'Unknown')
}
