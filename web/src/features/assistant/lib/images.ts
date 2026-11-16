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
import type { AssistantImageAttachment } from '../types'

export const MAX_ASSISTANT_IMAGES = 2
/** Mirrors the server ceiling so a border-case image is rejected early. */
export const MAX_ASSISTANT_IMAGE_BYTES = 2 * 1024 * 1024

const MAX_SOURCE_BYTES = 12 * 1024 * 1024
const MAX_EDGE = 1600
const ACCEPTED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])

export type AssistantImageErrorCode =
  | 'unsupported_type'
  | 'too_large'
  | 'too_many'
  | 'read_failed'

export class AssistantImageError extends Error {
  readonly code: AssistantImageErrorCode

  constructor(code: AssistantImageErrorCode) {
    super(code)
    this.name = 'AssistantImageError'
    this.code = code
  }
}

function dataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return Number.POSITIVE_INFINITY
  const payload = dataUrl.length - comma - 1
  return Math.floor((payload * 3) / 4)
}

async function loadDrawable(
  file: File
): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === 'function') {
    return await createImageBitmap(file)
  }
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    return image
  } finally {
    URL.revokeObjectURL(url)
  }
}

/**
 * Compresses a screenshot to a bounded WebP data URL. Screenshots are often
 * 2-4 MB PNGs; shrinking them here keeps the chat request small and keeps the
 * same image inside the server's per-image and total limits.
 */
export async function prepareAssistantImage(
  file: File
): Promise<AssistantImageAttachment> {
  if (!ACCEPTED_TYPES.has(file.type)) {
    throw new AssistantImageError('unsupported_type')
  }
  if (file.size > MAX_SOURCE_BYTES) {
    throw new AssistantImageError('too_large')
  }
  let drawable: ImageBitmap | HTMLImageElement
  try {
    drawable = await loadDrawable(file)
  } catch {
    throw new AssistantImageError('read_failed')
  }
  try {
    const width = 'width' in drawable ? drawable.width : 0
    const height = 'height' in drawable ? drawable.height : 0
    if (!width || !height) throw new AssistantImageError('read_failed')
    let edge = MAX_EDGE
    let quality = 0.85
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const scale = Math.min(1, edge / Math.max(width, height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(width * scale))
      canvas.height = Math.max(1, Math.round(height * scale))
      const context = canvas.getContext('2d')
      if (!context) throw new AssistantImageError('read_failed')
      // White matte so a transparent screenshot does not turn black if the
      // browser falls back to JPEG.
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.drawImage(drawable, 0, 0, canvas.width, canvas.height)
      let dataUrl = canvas.toDataURL('image/webp', quality)
      if (!dataUrl.startsWith('data:image/webp')) {
        dataUrl = canvas.toDataURL('image/jpeg', quality)
      }
      if (dataUrlBytes(dataUrl) <= MAX_ASSISTANT_IMAGE_BYTES) {
        return { id: crypto.randomUUID(), dataUrl }
      }
      quality = Math.max(0.5, quality - 0.12)
      edge = Math.round(edge * 0.8)
    }
    throw new AssistantImageError('too_large')
  } finally {
    if (typeof ImageBitmap !== 'undefined' && drawable instanceof ImageBitmap) {
      drawable.close()
    }
  }
}
