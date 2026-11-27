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
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Dialog } from '@/components/dialog'
import { RichContent } from '@/components/rich-content'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import { useNotifications } from '@/hooks/use-notifications'
import { formatDateTimeObject } from '@/lib/time'

/**
 * Opens the newest unread announcement as a dialog when the console loads.
 *
 * The bell only holds announcements until someone thinks to open it, so a bug
 * fix or a price change can go unnoticed for weeks. Showing the newest one
 * once — and marking it read on close — keeps that from happening without
 * stacking the older unread entries into a chain of popups; they stay in the
 * bell and on the dashboard.
 */
export function AnnouncementPopup() {
  const { t } = useTranslation()
  const notifications = useNotifications()
  const [announcement, setAnnouncement] = useState<Record<
    string,
    unknown
  > | null>(null)

  const candidate = notifications.popupAnnouncement

  useEffect(() => {
    if (!notifications.loading && candidate && !announcement) {
      setAnnouncement(candidate)
    }
  }, [notifications.loading, candidate, announcement])

  if (!announcement) return null

  const close = () => {
    notifications.dismissAnnouncement(announcement)
    setAnnouncement(null)
  }

  const content =
    typeof announcement.content === 'string' ? announcement.content : ''
  const extra = typeof announcement.extra === 'string' ? announcement.extra : ''
  const publishDate =
    typeof announcement.publishDate === 'string' ? announcement.publishDate : ''

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
      title={t('Announcements')}
      description={
        publishDate
          ? `${t('Published:')} ${formatDateTimeObject(new Date(publishDate))}`
          : undefined
      }
      contentClassName='sm:max-w-lg'
      contentHeight='auto'
      bodyClassName='space-y-4'
      footer={
        <Button onClick={close} autoFocus>
          {t('Got it')}
        </Button>
      }
    >
      <ScrollArea className='max-h-[min(58vh,520px)] pr-4'>
        <div className='space-y-4'>
          {content ? <RichContent breaks content={content} /> : null}
          {extra ? (
            <RichContent
              breaks
              content={extra}
              className='text-muted-foreground'
            />
          ) : null}
        </div>
      </ScrollArea>
    </Dialog>
  )
}
