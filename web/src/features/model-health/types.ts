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

/** Health buckets are derived from request counts server-side, never trusted from upstream. */
export type HealthStatus = 'green' | 'yellow' | 'red' | 'empty'

/** One time bucket of the statistics window (24h window => 30 minutes per slot). */
export interface HealthSlot {
  slot: number
  start_time: number
  end_time: number
  total_requests: number
  success_count: number
  success_rate: number
  status: HealthStatus
}

export interface ModelHealth {
  model: string
  display_name: string
  status: HealthStatus
  success_rate: number
  total_requests: number
  success_count: number
  slots: HealthSlot[]
}

/**
 * A group of models as shown publicly.
 *
 * `name` is the operator-defined alias, never the upstream group name — that
 * would leak the供应商's channel structure to every visitor.
 */
export interface ModelHealthGroup {
  name: string
  window: string
  synced_at: number
  models: ModelHealth[]
}

/**
 * Public model health payload.
 *
 * Deliberately narrower than the admin `/api/upstream_health` response: the
 * upstream panel URL, account, upstream group names and sync error details are
 * operator-only.
 */
export interface PublicModelHealthResponse {
  enabled: boolean
  window: string
  groups: ModelHealthGroup[]
}
