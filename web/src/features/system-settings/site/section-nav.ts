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
import { createSectionNav } from '../utils/section-registry'

export const SITE_SECTION_NAV = createSectionNav({
  sections: [
    { id: 'system-info', titleKey: 'System Information' },
    { id: 'assistant', titleKey: 'AI Assistant' },
    { id: 'notice', titleKey: 'System Notice' },
    { id: 'header-navigation', titleKey: 'Header navigation' },
    { id: 'sidebar-modules', titleKey: 'Sidebar modules' },
  ],
  defaultSection: 'system-info',
  basePath: '/system-settings/site',
  urlStyle: 'path',
})

export type SiteSectionId = (typeof SITE_SECTION_NAV.sectionIds)[number]

export const SITE_SECTION_IDS = SITE_SECTION_NAV.sectionIds
export const SITE_DEFAULT_SECTION = SITE_SECTION_NAV.defaultSection
export const getSiteSectionNavItems = SITE_SECTION_NAV.getSectionNavItems
