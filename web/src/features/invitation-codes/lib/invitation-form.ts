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
import { z } from 'zod'

import { parseQuotaFromDollars } from '@/lib/format'

import {
  INVITATION_CODE_VALIDATION,
  getInvitationCodeFormErrorMessages,
} from '../constants'

// ============================================================================
// Form Schema (use getInvitationCodeFormSchema(t) in components for i18n messages)
// ============================================================================

export function getInvitationCodeFormSchema(t: TFunction) {
  const msg = getInvitationCodeFormErrorMessages(t)
  return z.object({
    count: z
      .number()
      .min(INVITATION_CODE_VALIDATION.COUNT_MIN, msg.COUNT_INVALID)
      .max(INVITATION_CODE_VALIDATION.COUNT_MAX, msg.COUNT_INVALID),
    // Validate the converted quota, not the displayed amount: the input is in
    // the configured currency, so the int32 ceiling lands on a different number
    // depending on the exchange rate and quota-per-unit settings.
    quota_dollars: z
      .number()
      .min(0, msg.QUOTA_NEGATIVE)
      .refine(
        (amount) =>
          parseQuotaFromDollars(amount) <= INVITATION_CODE_VALIDATION.QUOTA_MAX,
        msg.QUOTA_TOO_LARGE
      ),
    remark: z
      .string()
      .max(
        INVITATION_CODE_VALIDATION.REMARK_MAX_LENGTH,
        msg.REMARK_LENGTH_INVALID
      ),
    // 注册后授予新用户的可用分组；空数组表示不额外授权
    usable_groups: z.array(z.string()),
  })
}

export type InvitationCodeFormValues = {
  count: number
  quota_dollars: number
  remark: string
  usable_groups: string[]
}

// ============================================================================
// Form Defaults
// ============================================================================

export const INVITATION_CODE_FORM_DEFAULT_VALUES: InvitationCodeFormValues = {
  count: 1,
  quota_dollars: 0,
  remark: '',
  usable_groups: [],
}
