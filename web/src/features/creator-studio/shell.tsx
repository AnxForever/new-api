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
import { useLocation } from '@tanstack/react-router'
import type { CSSProperties, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { SkipToMain } from '@/components/skip-to-main'
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar'
import { SearchProvider } from '@/context/search-provider'
import { getCookie } from '@/lib/cookies'
import { creatorStudioName } from '@/lib/creator-studio'

import {
  creatorNavigation,
  creatorToolHref,
  creatorToolIsActive,
} from './catalog'
import { CreatorCommandMenu } from './command-menu'
import { CreatorHeader } from './header'
import { CreatorSidebar } from './sidebar'
import { useCreatorDestinationEnabled } from './use-creator-navigation'

const sidebarDimensions = {
  '--sidebar-width': '16rem',
  '--sidebar-width-icon': '3rem',
} as CSSProperties

export function CreatorShell(props: { children: ReactNode }) {
  const { t } = useTranslation()
  const isToolEnabled = useCreatorDestinationEnabled()
  const href = useLocation({ select: (location) => location.href })
  const location = new URL(href, window.location.origin)
  const currentTool = creatorNavigation
    .flatMap((group) => [...group.items])
    .find((tool) => isToolEnabled(tool) && creatorToolIsActive(tool, location))
  const groups = creatorNavigation.map((group) => ({
    id: group.id,
    label: t(group.label),
    links: group.items.filter(isToolEnabled).map((item) => ({
      label: t(item.title),
      href: creatorToolHref(item),
    })),
  }))

  return (
    <SearchProvider>
      <SidebarProvider
        data-creator-workbench=''
        defaultOpen={getCookie('sidebar_state') !== 'false'}
        className='h-dvh min-h-0 overflow-hidden md:[--app-header-height:50px]'
        style={sidebarDimensions}
      >
        <SkipToMain />
        <CreatorSidebar workspace />
        <SidebarInset className='@container/content min-h-0 min-w-0 overflow-hidden'>
          <CreatorHeader
            title={currentTool ? t(currentTool.title) : creatorStudioName}
          />
          {props.children}
        </SidebarInset>
      </SidebarProvider>
      <CreatorCommandMenu groups={groups} />
    </SearchProvider>
  )
}
