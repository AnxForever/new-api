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
import type { GroupOption, ModelOption } from '../../types'

export function getModelFallback(
  models: ModelOption[],
  currentModel: string
): string | null {
  const hasCurrentModel = models.some((model) => model.value === currentModel)

  if (hasCurrentModel || models.length === 0) {
    return null
  }

  return models[0].value
}

// Mirrors the backend's audio-only detection (model.IsAudioOnlyModel). The
// chat picker is filtered server-side; this guard covers a stale selection
// that was persisted before the filter existed, and the window before the
// model list finishes loading. The speech channels carry the bare vendor name,
// the vendor's underscored ids and the site's hyphenated aliases, so match the
// vendor prefix without a separator.
export function isAudioModelName(model: string): boolean {
  const name = model.trim().toLowerCase()
  if (!name) {
    return false
  }

  return name.includes('tts') || name.startsWith('eleven')
}

export function shouldClearModelForGroup(
  models: ModelOption[],
  currentModel: string
): boolean {
  if (currentModel === '') {
    return false
  }

  return !models.some((model) => model.value === currentModel)
}

export function getGroupFallback(
  groups: GroupOption[],
  currentGroup: string,
  preferredGroup = ''
): string | null {
  const hasCurrentGroup = groups.some((group) => group.value === currentGroup)

  if (hasCurrentGroup || groups.length === 0) {
    return null
  }

  // A site that splits groups by purpose usually has no "default" group. The
  // signed-in user's own group is the natural chat default; picking groups[0]
  // instead would land them in whatever group happens to sort first (often a
  // chat-only or image-only group).
  return (
    groups.find((group) => group.value === preferredGroup)?.value ??
    groups.find((group) => group.value === 'default')?.value ??
    groups[0].value
  )
}

export function getOptionLoadErrorMessage(
  error: unknown,
  fallbackMessage: string
): string {
  return error instanceof Error ? error.message : fallbackMessage
}
