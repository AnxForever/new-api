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
import { Link } from '@tanstack/react-router'
import { BookOpen, Ellipsis, FolderClosed } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { LanguageSwitcher } from '@/components/language-switcher'
import { Header } from '@/components/layout/components/header'
import { NotificationPopover } from '@/components/notification-popover'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { AssistantHeaderSlot } from '@/features/assistant/components/assistant-launcher'
import { useNotifications } from '@/hooks/use-notifications'
import { useTopNavLinks } from '@/hooks/use-top-nav-links'

import { CreatorBalanceChip } from './balance-chip'
import { wallet, works } from './catalog'
import { useCreatorDestinationEnabled } from './use-creator-navigation'

export function CreatorHeader(props: { title: string }) {
  const { t } = useTranslation()
  const topNavLinks = useTopNavLinks()
  const notifications = useNotifications()
  const isToolEnabled = useCreatorDestinationEnabled()
  const docs = topNavLinks.find((link) => link.title === t('Docs'))
  const walletEnabled = isToolEnabled(wallet)
  const filesLink = isToolEnabled(works) ? (
    <Link to='/voice-studio' search={{ tool: 'works' }} />
  ) : null

  return (
    <Header className='bg-background h-12 border-b md:h-[50px] max-sm:[&>div]:gap-1'>
      <span className='min-w-0 flex-1 truncate text-xs font-medium sm:text-sm xl:max-w-[30%]'>
        {props.title}
      </span>
      <Search
        placeholder={t('Search...')}
        className='bg-background h-9 w-9 flex-none justify-center rounded-xl p-0 md:h-8 md:w-8 lg:w-48 lg:justify-start lg:pe-12 xl:absolute xl:start-1/2 xl:w-64 xl:-translate-x-1/2 xl:rtl:translate-x-1/2 [&>kbd]:hidden lg:[&>kbd]:flex [&>span]:ms-7 [&>span]:hidden lg:[&>span]:inline'
      />

      <div className='ms-auto flex shrink-0 items-center gap-0.5 sm:gap-1.5 [&_button]:size-9 [&_button]:rounded-lg md:[&_button]:size-8'>
        {docs && (
          <Button
            size='sm'
            variant='outline'
            className='hidden h-8 rounded-lg px-3 sm:inline-flex'
            aria-label={t('Docs')}
            render={
              <a href={docs.href} target='_blank' rel='noopener noreferrer' />
            }
          >
            {docs.title}
          </Button>
        )}
        {walletEnabled && (
          <div className='hidden sm:block'>
            <CreatorBalanceChip />
          </div>
        )}
        <AssistantHeaderSlot />
        {filesLink && (
          <Button
            size='icon'
            variant='outline'
            className='hidden sm:inline-flex'
            aria-label={t('Files')}
            title={t('Files')}
            render={filesLink}
          >
            <FolderClosed aria-hidden='true' className='size-4' />
          </Button>
        )}
        <div className='hidden sm:block'>
          <LanguageSwitcher />
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant='outline'
                size='icon'
                className='sm:hidden'
                aria-label={t('More tools')}
              />
            }
          >
            <Ellipsis aria-hidden='true' className='size-4' />
          </DropdownMenuTrigger>
          <DropdownMenuContent align='end' className='min-w-40'>
            {docs && (
              <DropdownMenuItem
                render={
                  <a
                    href={docs.href}
                    target='_blank'
                    rel='noopener noreferrer'
                  />
                }
              >
                <BookOpen aria-hidden='true' />
                {docs.title}
              </DropdownMenuItem>
            )}
            {filesLink && (
              <DropdownMenuItem render={filesLink}>
                <FolderClosed aria-hidden='true' />
                {t('Files')}
              </DropdownMenuItem>
            )}
            {walletEnabled && <CreatorBalanceChip inMenu />}
            <LanguageSwitcher presentation='submenu' />
          </DropdownMenuContent>
        </DropdownMenu>
        <NotificationPopover
          open={notifications.popoverOpen}
          onOpenChange={notifications.setPopoverOpen}
          unreadCount={notifications.unreadCount}
          activeTab={notifications.activeTab}
          onTabChange={notifications.setActiveTab}
          notice={notifications.notice}
          announcements={notifications.announcements}
          loading={notifications.loading}
          className='border-border [&_[data-slot=badge]]:bg-destructive size-8 border [&_[data-slot=badge]]:text-white [&_svg]:size-4'
        />
        <ProfileDropdown />
      </div>
    </Header>
  )
}
