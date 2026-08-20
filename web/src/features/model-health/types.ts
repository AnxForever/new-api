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
export interface ApiResponse<T = unknown> {
  success: boolean
  message?: string
  data: T
}

export interface ModelHealth {
  model: string
  status: string // green / yellow / red
  success_rate: number
  total_requests: number
  success_count: number
}

export interface ModelHealthSnapshot {
  group: string
  window: string
  synced_at: number
  models: ModelHealth[]
}

/**
 * Public model health payload.
 *
 * Deliberately narrower than the admin `/api/upstream_health` response: the
 * upstream panel URL, account and sync error details are operator-only.
 */
export interface PublicModelHealthResponse {
  enabled: boolean
  snapshot: ModelHealthSnapshot
}
