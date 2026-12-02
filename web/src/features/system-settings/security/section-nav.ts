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

export const SECURITY_SECTION_NAV = createSectionNav({
  sections: [
    { id: 'rate-limit', titleKey: 'Rate Limiting' },
    { id: 'ssrf', titleKey: 'SSRF Protection' },
    { id: 'token-limits', titleKey: 'Token Limits' },
  ],
  defaultSection: 'rate-limit',
  basePath: '/system-settings/security',
  urlStyle: 'path',
})

export type SecuritySectionId = (typeof SECURITY_SECTION_NAV.sectionIds)[number]

export const SECURITY_SECTION_IDS = SECURITY_SECTION_NAV.sectionIds
export const SECURITY_DEFAULT_SECTION = SECURITY_SECTION_NAV.defaultSection
export const getSecuritySectionNavItems =
  SECURITY_SECTION_NAV.getSectionNavItems
