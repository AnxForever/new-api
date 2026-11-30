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
import type { MusicCompositionPlan } from '@/features/voice-tools/api'

export type MusicCompositionStatus = 'loading' | 'complete' | 'error'

// One row in the studio's composition list. Audio lives in a blob URL for the
// current visit; the gateway consume log is the durable record.
export type MusicComposition = {
  id: string
  prompt: string
  lengthMS: number
  modelID: string
  instrumental: boolean
  outputFormat: string
  seed?: number
  storeForInpainting?: boolean
  signWithC2PA?: boolean
  respectSectionsDurations?: boolean
  compositionPlan?: MusicCompositionPlan
  createdAt: number
  status: MusicCompositionStatus
  url?: string
  songID?: string
  error?: string
}

export type MusicPromptInput = {
  prompt: string
  lengthMS: number
  modelID: string
  instrumental: boolean
  outputFormat: string
  seed?: number
  storeForInpainting?: boolean
  signWithC2PA?: boolean
  respectSectionsDurations?: boolean
  compositionPlan?: MusicCompositionPlan
}
