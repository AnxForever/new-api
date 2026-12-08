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
import {
  Activity,
  AudioLines,
  AudioWaveform,
  Box,
  ClipboardList,
  CreditCard,
  FileText,
  FlaskConical,
  Gauge,
  Gift,
  Key,
  KeyRound,
  LayoutDashboard,
  LifeBuoy,
  ListTodo,
  MessageSquare,
  Music4,
  PlugZap,
  Radio,
  HeartPulse,
  Image as ImageIcon,
  Inbox,
  ServerCog,
  Settings,
  ShieldCheck,
  User,
  Users,
  Wallet,
  Workflow,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { SidebarBadges, SidebarData } from '@/components/layout/types'
import { isCreatorStudio } from '@/lib/creator-studio'
import { ROLE } from '@/lib/roles'

/**
 * Root navigation groups for the application sidebar.
 *
 * These are shown when the URL does not match any nested sidebar view
 * registered in `layout/lib/sidebar-view-registry.ts`.
 */
export function useSidebarData(badges: SidebarBadges = {}): SidebarData {
  const { t } = useTranslation()

  return {
    navGroups: [
      {
        id: 'chat',
        title: t('Chat'),
        items: [
          {
            title: t('Playground'),
            url: '/playground',
            icon: FlaskConical,
          },
          {
            title: t('Voice Studio'),
            url: '/voice-studio',
            icon: AudioLines,
          },
          ...(isCreatorStudio
            ? [
                {
                  title: t('Voice packages'),
                  url: '/voice-studio/package',
                  icon: Gift,
                },
              ]
            : []),
          {
            // 音乐工作台：走站内 /api/user/voices/music，按秒计费
            title: t('Music Studio'),
            url: '/music-studio',
            icon: Music4,
          },
          {
            // 用户自带 ElevenLabs Key，本站只转发、不计费
            title: t('Voice Workbench'),
            url: '/voice-byok',
            icon: KeyRound,
          },
          {
            // 生图工作台是独立静态页，用整页跳转而不是前端路由
            title: t('Image Studio'),
            url: '/studio/',
            icon: ImageIcon,
            external: true,
          },
          {
            title: t('Chat'),
            icon: MessageSquare,
            type: 'chat-presets',
          },
        ],
      },
      {
        id: 'general',
        title: t('General'),
        items: [
          {
            title: t('Overview'),
            url: '/dashboard/overview',
            icon: Activity,
          },
          {
            title: t('Dashboard'),
            url: '/dashboard/models',
            icon: LayoutDashboard,
          },
          {
            title: t('API Keys'),
            url: '/keys',
            icon: Key,
          },
          {
            title: t('Usage Logs'),
            url: '/usage-logs/common',
            icon: FileText,
          },
          {
            title: t('Audit Logs'),
            url: '/usage-logs/audit',
            icon: ClipboardList,
          },
          {
            title: t('Task Logs'),
            url: '/usage-logs/task',
            activeUrls: ['/usage-logs/drawing'],
            configUrls: ['/usage-logs/drawing', '/usage-logs/task'],
            icon: ListTodo,
          },
        ],
      },
      {
        id: 'personal',
        title: t('Personal'),
        items: [
          {
            title: t('Wallet'),
            url: '/wallet',
            icon: Wallet,
          },
          {
            title: t('Profile'),
            url: '/profile',
            icon: User,
          },
          {
            title: t('Security & Access'),
            url: '/security',
            icon: ShieldCheck,
          },
          {
            title: t('My support requests'),
            url: '/support',
            icon: LifeBuoy,
          },
        ],
      },
      {
        id: 'admin',
        title: t('Admin'),
        items: [
          {
            title: t('Channels'),
            url: '/channels',
            icon: Radio,
          },
          {
            title: t('Models'),
            url: '/models/metadata',
            icon: Box,
          },
          {
            title: t('Users'),
            url: '/users',
            icon: Users,
          },
          {
            title: t('Support inbox'),
            url: '/support-inbox',
            icon: Inbox,
            requiredRole: ROLE.ADMIN,
            badge: badges.supportTickets,
          },
          {
            title: t('Gallery'),
            url: '/gallery',
            icon: ImageIcon,
            requiredRole: ROLE.ADMIN,
          },
          {
            title: t('Model Health'),
            url: '/upstream-health',
            icon: HeartPulse,
          },
          {
            title: t('Voice Account Health'),
            url: '/voice-health',
            icon: Gauge,
            requiredRole: ROLE.ADMIN,
          },
          {
            title: t('Shared account operations'),
            url: '/voice-tools',
            icon: AudioWaveform,
            requiredRole: ROLE.ADMIN,
          },
          {
            title: t('Subscriptions'),
            url: '/subscriptions',
            icon: CreditCard,
          },
          {
            title: t('System Info'),
            url: '/system-info',
            icon: ServerCog,
            requiredRole: ROLE.SUPER_ADMIN,
          },
          {
            title: t('Plugins'),
            url: '/task-plugins',
            icon: PlugZap,
            requiredRole: ROLE.SUPER_ADMIN,
          },
          {
            title: t('Request processing'),
            url: '/request-processing',
            icon: Workflow,
            requiredRole: ROLE.SUPER_ADMIN,
          },
          {
            title: t('System Settings'),
            url: '/system-settings/site',
            activeUrls: ['/system-settings'],
            icon: Settings,
            requiredRole: ROLE.SUPER_ADMIN,
            // Model pricing lives in System Settings.
            badge: badges.modelPricing,
          },
        ],
      },
    ],
  }
}
