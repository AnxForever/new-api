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
import { z } from 'zod'

// ============================================================================
// Invitation Code Schema & Types
// ============================================================================

export const invitationCodeSchema = z.object({
  id: z.number(),
  code: z.string(),
  status: z.number(), // 1: valid, 0: used, -1: disabled
  quota: z.number(),
  created_by: z.number(),
  used_by: z.number(),
  remark: z.string(),
  usable_groups: z.string().optional(),
  created_at: z.number(),
  used_at: z.number(),
})

export type InvitationCode = z.infer<typeof invitationCodeSchema>

// ============================================================================
// API Request/Response Types
// ============================================================================

export interface ApiResponse<T = unknown> {
  success: boolean
  message?: string
  data?: T
}

export interface GetInvitationCodesParams {
  p?: number
  page_size?: number
  /** Filter by status; omit for all. 1: valid, 0: used, -1: disabled */
  status?: number
  /** Fuzzy match against code or remark */
  keyword?: string
}

export interface GetInvitationCodesResponse {
  success: boolean
  message?: string
  data?: {
    items: InvitationCode[]
    total: number
    page: number
    page_size: number
  }
}

export interface GenerateInvitationCodesPayload {
  count: number
  quota: number
  remark: string
  usable_groups: string[]
}

// ============================================================================
// Dialog Types
// ============================================================================

export type InvitationCodesDialogType = 'create' | 'delete'
