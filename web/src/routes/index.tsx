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
import { createFileRoute } from '@tanstack/react-router'

import { AnnouncementPopup } from '@/components/announcement-popup'
import { CreatorHome } from '@/features/creator-studio/home'
import { Home } from '@/features/home'
import { isCreatorStudio } from '@/lib/creator-studio'

const homeAnnouncementId = import.meta.env.VITE_HOME_ANNOUNCEMENT_ID?.trim()

export const Route = createFileRoute('/')({
  component: HomeRoute,
})

function HomeRoute() {
  if (isCreatorStudio) return <CreatorHome />

  return (
    <>
      <Home />
      {homeAnnouncementId ? (
        <AnnouncementPopup announcementId={homeAnnouncementId} />
      ) : null}
    </>
  )
}
