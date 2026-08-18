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

import type { StatusBadgeProps } from '@/components/status-badge'

// ============================================================================
// Invitation Code Status Configuration
// ============================================================================

export const INVITATION_CODE_STATUS = {
  VALID: 1,
  USED: 0,
  DISABLED: -1,
} as const

// labelKey values are i18n keys; use t(config.labelKey) in components
export const INVITATION_CODE_STATUSES: Record<
  number,
  Pick<StatusBadgeProps, 'variant'> & {
    labelKey: string
    value: number
  }
> = {
  [INVITATION_CODE_STATUS.VALID]: {
    labelKey: 'Unused',
    variant: 'success',
    value: INVITATION_CODE_STATUS.VALID,
  },
  [INVITATION_CODE_STATUS.USED]: {
    labelKey: 'Used',
    variant: 'neutral',
    value: INVITATION_CODE_STATUS.USED,
  },
  [INVITATION_CODE_STATUS.DISABLED]: {
    labelKey: 'Disabled',
    variant: 'warning',
    value: INVITATION_CODE_STATUS.DISABLED,
  },
} as const

/** Status values accepted by the list filter, as URL-safe strings. */
export const INVITATION_CODE_FILTER_VALUES = ['1', '0', '-1'] as const

export function getInvitationCodeStatusOptions(t: TFunction) {
  return Object.values(INVITATION_CODE_STATUSES).map((config) => ({
    label: t(config.labelKey),
    value: String(config.value),
  }))
}

// ============================================================================
// Validation Constants
// ============================================================================

export const INVITATION_CODE_VALIDATION = {
  COUNT_MIN: 1,
  COUNT_MAX: 100,
  REMARK_MAX_LENGTH: 255,
  // The backend stores granted quota into an int32 column. Anything above this
  // overflows into a negative balance, so the form must reject it before submit.
  // Keep in sync with common.MaxQuota (math.MaxInt32).
  QUOTA_MAX: 2147483647,
} as const

// ============================================================================
// Error Messages (i18n keys; use t(ERROR_MESSAGES.xxx) when displaying)
// ============================================================================

export const ERROR_MESSAGES = {
  LOAD_FAILED: 'Failed to load invitation codes',
  CREATE_FAILED: 'Failed to create invitation codes',
  DELETE_FAILED: 'Failed to delete invitation code',
  COUNT_INVALID: 'Count must be between {{min}} and {{max}}',
  REMARK_LENGTH_INVALID: 'Remark must be at most {{max}} characters',
  QUOTA_NEGATIVE: 'Quota must be a positive number',
  QUOTA_TOO_LARGE: 'Quota exceeds the maximum allowed value',
  STATUS_UPDATE_FAILED: 'Failed to update invitation code status',
} as const

/** For form schema only: returns translated messages with interpolation. */
export function getInvitationCodeFormErrorMessages(t: TFunction) {
  return {
    COUNT_INVALID: t(ERROR_MESSAGES.COUNT_INVALID, {
      min: INVITATION_CODE_VALIDATION.COUNT_MIN,
      max: INVITATION_CODE_VALIDATION.COUNT_MAX,
    }),
    REMARK_LENGTH_INVALID: t(ERROR_MESSAGES.REMARK_LENGTH_INVALID, {
      max: INVITATION_CODE_VALIDATION.REMARK_MAX_LENGTH,
    }),
    QUOTA_NEGATIVE: t(ERROR_MESSAGES.QUOTA_NEGATIVE),
    QUOTA_TOO_LARGE: t(ERROR_MESSAGES.QUOTA_TOO_LARGE),
  } as const
}

// ============================================================================
// Success Messages (i18n keys; use t(SUCCESS_MESSAGES.xxx) when displaying)
// ============================================================================

export const SUCCESS_MESSAGES = {
  INVITATION_CODES_CREATED: 'Invitation code(s) created successfully',
  INVITATION_CODE_DELETED: 'Invitation code deleted successfully',
  INVITATION_CODE_STATUS_UPDATED: 'Invitation code status updated',
  COPY_ALL_SUCCESS: 'All invitation codes copied to clipboard',
} as const
