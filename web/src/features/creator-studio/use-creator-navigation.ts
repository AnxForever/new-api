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
import { useStatus } from '@/hooks/use-status'
import { isSidebarModuleEnabledFromStatus } from '@/lib/nav-modules'

import { creatorHome, type CreatorDestination } from './catalog'

export function isCreatorDestinationEnabled(
  destination: CreatorDestination,
  status: Record<string, unknown> | null
): boolean {
  if (destination === creatorHome) return true
  if ('sidebarModule' in destination) {
    return isSidebarModuleEnabledFromStatus(
      status,
      destination.sidebarModule.section,
      destination.sidebarModule.module
    )
  }
  return isSidebarModuleEnabledFromStatus(status, 'chat', 'voice')
}

export function useCreatorDestinationEnabled() {
  const { status } = useStatus()
  const record = status as Record<string, unknown> | null

  return (destination: CreatorDestination) =>
    isCreatorDestinationEnabled(destination, record)
}
