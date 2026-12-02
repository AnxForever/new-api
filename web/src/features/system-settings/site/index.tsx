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
import { SettingsPage } from '../components/settings-page'
import type { SiteSettings } from '../types'
import { SITE_DEFAULT_SECTION } from './section-nav'
import { getSiteSectionContent, getSiteSectionMeta } from './section-registry'

const defaultSiteSettings: SiteSettings = {
  Notice: '',
  SystemName: 'New API',
  Logo: '',
  Footer: '',
  About: '',
  HomePageContent: '',
  ServerAddress: '',
  TaskPublicAddress: '',
  'general_setting.docs_link': '',
  'legal.user_agreement': '',
  'legal.privacy_policy': '',
  HeaderNavModules: '',
  SidebarModulesAdmin: '',
  'assistant_setting.enabled': false,
  'assistant_setting.knowledge_enabled': false,
  'assistant_setting.knowledge_entries': '[]',
  'assistant_setting.model': 'glm-4.5-flash',
  'assistant_setting.group': 'default',
  'assistant_setting.channel_id': 0,
  'assistant_setting.daily_limit': 20,
  'assistant_setting.max_tool_rounds': 3,
  'assistant_setting.max_history_messages': 12,
  'assistant_setting.max_input_chars': 2000,
  'assistant_setting.max_output_tokens': 800,
  'assistant_setting.max_concurrent': 50,
  'assistant_setting.allow_write_actions': true,
  'assistant_setting.confirm_ttl_seconds': 300,
  'assistant_setting.temperature': 0.3,
  'assistant_setting.request_timeout_seconds': 90,
  'assistant_setting.support_enabled': false,
  'assistant_setting.support_cooldown_minutes': 10,
  'assistant_setting.system_prompt': '',
}

export function SiteSettings() {
  return (
    <SettingsPage
      routePath='/_authenticated/system-settings/site/$section'
      defaultSettings={defaultSiteSettings}
      defaultSection={SITE_DEFAULT_SECTION}
      getSectionContent={getSiteSectionContent}
      getSectionMeta={getSiteSectionMeta}
    />
  )
}
