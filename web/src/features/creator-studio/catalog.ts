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
  AudioLines,
  AudioWaveform,
  Captions,
  FileAudio2,
  FolderOpen,
  Gift,
  House,
  KeyRound,
  LayoutGrid,
  Languages,
  MessageSquare,
  Mic,
  Music4,
  PanelsTopLeft,
  ReceiptText,
  Speech,
  Waves,
  WandSparkles,
  WalletCards,
} from 'lucide-react'

export const speech = {
  title: 'Text to speech',
  icon: AudioLines,
  tool: 'single',
} as const

export const works = {
  title: 'My works',
  icon: FolderOpen,
  tool: 'works',
} as const

export const cloneVoice = {
  title: 'Clone a voice',
  icon: Mic,
  path: '/voice-studio/clone',
} as const

export const voiceDesign = {
  title: 'Voice Design',
  icon: WandSparkles,
  path: '/voice-studio/design',
} as const

export const voiceAgent = {
  title: 'Voice Agent',
  icon: MessageSquare,
  path: '/voice-agent',
} as const

export const audioTools = [
  { title: 'Long speech', icon: FileAudio2, tool: 'tts' },
  { title: 'Dialogue', icon: MessageSquare, tool: 'dialogue' },
  { title: 'Sound effects', icon: AudioWaveform, tool: 'sfx' },
  { title: 'Speech to text', icon: Captions, tool: 'stt' },
  { title: 'Voice changer', icon: Speech, tool: 'changer' },
  { title: 'AI dubbing', icon: Languages, tool: 'dubbing' },
] as const

export const musicStudio = {
  title: 'Music Studio',
  icon: Music4,
  path: '/music-studio',
} as const

export const voiceWorkbench = {
  title: 'Voice Workbench',
  icon: KeyRound,
  path: '/voice-byok',
} as const

export const otherWorkspaces = [
  voiceAgent,
  musicStudio,
  voiceWorkbench,
] as const

export const creatorHome = {
  title: 'Home',
  icon: House,
  path: '/',
} as const
export const voices = {
  title: 'Voices',
  icon: LayoutGrid,
  path: '/voice-studio/voices',
} as const
export const studio = {
  title: 'Studio',
  icon: PanelsTopLeft,
  path: '/voice-studio/studio',
} as const
export const assets = { ...works, title: 'Assets' } as const
export const createVoice = {
  title: 'Create voice',
  icon: Mic,
  path: '/voice-studio/create',
} as const
export const music = { ...musicStudio, title: 'Music' } as const
export const isolation = {
  title: 'Audio isolation',
  icon: Waves,
  tool: 'isolation',
} as const

// Account pages are shared with the relay site; each keeps the sidebar module
// that admins use to hide it there.
export const wallet = {
  title: 'Wallet',
  icon: WalletCards,
  path: '/wallet',
  sidebarModule: { section: 'personal', module: 'topup' },
} as const
export const apiKeys = {
  title: 'API Keys',
  icon: KeyRound,
  path: '/keys',
  sidebarModule: { section: 'console', module: 'token' },
} as const
export const usageLogs = {
  title: 'Usage Logs',
  icon: ReceiptText,
  path: '/usage-logs',
  sidebarModule: { section: 'console', module: 'log' },
} as const
export const voicePackage = {
  title: 'Voice package',
  icon: Gift,
  path: '/voice-studio/package',
} as const
export const accountTools = [voicePackage, wallet, apiKeys, usageLogs] as const

export const primaryTools = [creatorHome, voices, studio, assets] as const
export const pinnedTools = [
  speech,
  createVoice,
  audioTools[2],
  isolation,
  audioTools[4],
  music,
  audioTools[3],
  audioTools[5],
] as const
export const moreTools = [
  audioTools[0],
  audioTools[1],
  cloneVoice,
  voiceDesign,
  voiceWorkbench,
] as const

export const creatorNavigation = [
  { id: 'workspace', label: 'Workspaces', items: primaryTools },
  { id: 'pinned', label: 'Pinned', items: pinnedTools },
  { id: 'more', label: 'More tools', items: moreTools },
  { id: 'agent', label: 'Voice Agent', items: [voiceAgent] },
  { id: 'account', label: 'Account', items: accountTools },
] as const

export type CreatorDestination =
  | typeof works
  | (typeof otherWorkspaces)[number]
  | (typeof creatorNavigation)[number]['items'][number]

export function creatorToolHref(tool: CreatorDestination): string {
  if ('tool' in tool) return `/voice-studio?tool=${tool.tool}`
  return tool.path
}

export function creatorToolIsActive(
  tool: CreatorDestination,
  location: URL
): boolean {
  const path = location.pathname.replace(/\/+$/, '') || '/'
  if ('tool' in tool) {
    return (
      path === '/voice-studio' &&
      (location.searchParams.get('tool') ?? 'single') === tool.tool
    )
  }
  if (!('path' in tool)) return false
  return (
    tool.path === path ||
    (tool.path !== '/' && path.startsWith(`${tool.path}/`))
  )
}
