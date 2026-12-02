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
import { AppWindow, ArrowUpRight, ChevronsUpDown, Ellipsis } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { SystemBrand } from '@/components/layout/components/system-brand'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from '@/components/ui/sidebar'
import { useTopNavLinks } from '@/hooks/use-top-nav-links'
import { creatorStudioName } from '@/lib/creator-studio'
import { cn } from '@/lib/utils'

import {
  accountTools,
  audioTools,
  cloneVoice,
  createVoice,
  creatorHome,
  creatorToolIsActive,
  moreTools,
  otherWorkspaces,
  pinnedTools,
  primaryTools,
  speech,
  voiceAgent,
  voiceDesign,
  works,
  type CreatorDestination,
} from './catalog'
import { CreatorToolLink } from './tool-link'
import { useCreatorDestinationEnabled } from './use-creator-navigation'

const publicGroups = [
  { label: 'Tools', items: [speech, ...audioTools] },
  { label: 'Voice', items: [cloneVoice, voiceDesign] },
  { label: 'Workspaces', items: otherWorkspaces },
] as const

const workspaceRow =
  'h-10 rounded-lg px-2.5 text-[13px] font-medium text-muted-foreground data-active:text-sidebar-foreground md:h-8'

export function CreatorSidebar(props: { workspace?: boolean }) {
  const { t } = useTranslation()
  const { isMobile, setOpenMobile } = useSidebar()
  const isToolEnabled = useCreatorDestinationEnabled()
  const topNavLinks = useTopNavLinks()
  const docs = topNavLinks.find((link) => link.title === t('Docs'))
  const href = useLocation({ select: (location) => location.href })
  const location = new URL(href, window.location.origin)
  const workspace = props.workspace === true
  const inAgent = creatorToolIsActive(voiceAgent, location)

  function renderTool(tool: CreatorDestination) {
    const isCurrent = creatorToolIsActive(tool, location)
    const isActive =
      isCurrent ||
      (tool === createVoice &&
        (creatorToolIsActive(cloneVoice, location) ||
          creatorToolIsActive(voiceDesign, location)))
    const label = t(tool.title)

    return (
      <SidebarMenuItem key={tool.title}>
        <SidebarMenuButton
          isActive={isActive}
          tooltip={label}
          className={workspaceRow}
          render={
            <CreatorToolLink
              destination={tool}
              aria-current={isCurrent ? 'page' : undefined}
              preload={isMobile ? false : undefined}
              onClick={() => setOpenMobile(false)}
            />
          }
        >
          <tool.icon aria-hidden='true' />
          <span>{label}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    )
  }

  return (
    <Sidebar
      collapsible='icon'
      variant='sidebar'
      className={workspace ? 'top-0 h-dvh' : undefined}
    >
      {workspace && (
        <SidebarHeader className='h-[var(--app-header-height)] shrink-0 items-start justify-center px-3 py-0 group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:px-1 group-data-[collapsible=icon]:[&_span]:hidden'>
          <SystemBrand variant='inline' />
        </SidebarHeader>
      )}
      <SidebarContent className={workspace ? 'py-0' : 'py-2'}>
        <nav aria-label={t('Workspaces')}>
          <SidebarGroup className={workspace ? 'px-3 py-0' : undefined}>
            <SidebarMenu className={workspace ? 'gap-1' : undefined}>
              {(workspace ? primaryTools : [creatorHome, works])
                .filter(isToolEnabled)
                .map(renderTool)}
            </SidebarMenu>
          </SidebarGroup>
          {workspace ? (
            <SidebarGroup className='mt-3 px-3 py-0'>
              <SidebarGroupLabel className='h-7 px-2 text-xs'>
                {t('Pinned')}
              </SidebarGroupLabel>
              <SidebarMenu className='gap-1'>
                {pinnedTools.filter(isToolEnabled).map(renderTool)}
              </SidebarMenu>
              <Collapsible>
                <CollapsibleTrigger
                  render={
                    <SidebarMenuButton
                      tooltip={t('More tools')}
                      className={cn(workspaceRow, 'mt-1')}
                    />
                  }
                >
                  <Ellipsis aria-hidden='true' />
                  <span>{t('More tools')}</span>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <SidebarMenu className='mt-1 gap-1'>
                    {moreTools.filter(isToolEnabled).map(renderTool)}
                  </SidebarMenu>
                </CollapsibleContent>
              </Collapsible>
            </SidebarGroup>
          ) : (
            publicGroups.map((group) => (
              <SidebarGroup key={group.label}>
                <SidebarGroupLabel>{t(group.label)}</SidebarGroupLabel>
                <SidebarMenu>
                  {group.items.filter(isToolEnabled).map(renderTool)}
                </SidebarMenu>
              </SidebarGroup>
            ))
          )}
          {workspace && accountTools.some(isToolEnabled) && (
            <SidebarGroup className='mt-3 px-3 py-0'>
              <SidebarGroupLabel className='h-7 px-2 text-xs'>
                {t('Account')}
              </SidebarGroupLabel>
              <SidebarMenu className='gap-1'>
                {accountTools.filter(isToolEnabled).map(renderTool)}
              </SidebarMenu>
            </SidebarGroup>
          )}
        </nav>
      </SidebarContent>
      <SidebarFooter className={workspace ? 'px-3 pb-3' : undefined}>
        <SidebarMenu className={workspace ? 'gap-1' : undefined}>
          {docs && (
            <SidebarMenuItem>
              <SidebarMenuButton
                tooltip={t('API docs')}
                className={workspaceRow}
                render={
                  <a
                    href={docs.href}
                    target='_blank'
                    rel='noopener noreferrer'
                  />
                }
              >
                <ArrowUpRight aria-hidden='true' />
                <span>{t('API docs')}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
          {workspace && (
            <SidebarMenuItem>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <SidebarMenuButton
                      tooltip={t('Workspaces')}
                      className={workspaceRow}
                    />
                  }
                >
                  <AppWindow aria-hidden='true' />
                  <span>{inAgent ? t('Voice Agent') : creatorStudioName}</span>
                  <ChevronsUpDown
                    aria-hidden='true'
                    className='ms-auto size-3 group-data-[collapsible=icon]:hidden'
                  />
                </DropdownMenuTrigger>
                <DropdownMenuContent side='top' align='start'>
                  <DropdownMenuItem
                    render={
                      <CreatorToolLink
                        destination={creatorHome}
                        onClick={() => setOpenMobile(false)}
                      />
                    }
                  >
                    <AppWindow aria-hidden='true' />
                    {creatorStudioName}
                  </DropdownMenuItem>
                  {isToolEnabled(voiceAgent) && (
                    <DropdownMenuItem
                      render={
                        <CreatorToolLink
                          destination={voiceAgent}
                          onClick={() => setOpenMobile(false)}
                        />
                      }
                    >
                      <voiceAgent.icon aria-hidden='true' />
                      {t('Voice Agent')}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </SidebarMenuItem>
          )}
        </SidebarMenu>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  )
}
