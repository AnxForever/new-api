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
import { api } from '@/lib/api'

import type {
  ApiResponse,
  GenerateInvitationCodesPayload,
  GetInvitationCodesParams,
  GetInvitationCodesResponse,
} from './types'

// ============================================================================
// Invitation Code Management
// ============================================================================

// Get paginated invitation codes list
export async function getInvitationCodes(
  params: GetInvitationCodesParams = {}
): Promise<GetInvitationCodesResponse> {
  const { p = 1, page_size = 10, status, keyword } = params
  const query = new URLSearchParams({
    p: String(p),
    page_size: String(page_size),
  })
  if (status !== undefined) query.set('status', String(status))
  if (keyword) query.set('keyword', keyword)

  const res = await api.get(`/api/invitation-code/?${query.toString()}`)
  return res.data
}

// Generate invitation codes in batch; returns the generated code strings
export async function generateInvitationCodes(
  data: GenerateInvitationCodesPayload
): Promise<ApiResponse<string[]>> {
  const res = await api.post('/api/invitation-code/', data)
  return res.data
}

// Enable or disable an invitation code. Used codes cannot be changed.
export async function updateInvitationCodeStatus(
  id: number,
  status: number
): Promise<ApiResponse> {
  const res = await api.put(`/api/invitation-code/${id}/status`, { status })
  return res.data
}

// Delete a single invitation code
export async function deleteInvitationCode(id: number): Promise<ApiResponse> {
  const res = await api.delete(`/api/invitation-code/${id}`)
  return res.data
}
