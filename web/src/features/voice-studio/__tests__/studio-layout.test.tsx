/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeEach, expect, it, vi } from 'vitest'

import en from '@/i18n/locales/en.json'
import zh from '@/i18n/locales/zh.json'

import { VoiceStudio } from '..'

vi.mock('@/features/playground/api', () => ({
  getUserGroups: vi
    .fn()
    .mockResolvedValue([{ value: '语音-官方', label: '语音-官方' }]),
  synthesizeSpeech: vi.fn(),
}))

vi.mock('@/features/playground/hooks/use-speech-groups', () => ({
  useSpeechGroups: () => ({
    groups: [{ value: '语音-官方', label: '语音-官方' }],
    modelsByGroup: {},
    isLoading: false,
  }),
}))

vi.mock('@/features/playground/hooks/use-playground-voice', () => ({
  usePlaygroundVoice: () => ({
    config: { model: 'eleven-v4', voiceId: 'Sarah' },
    currentVoice: { name: 'Sarah' },
  }),
}))

vi.mock('@/features/voice-tools/use-user-voice-context', () => ({
  useUserVoiceContext: () => ({
    group: '语音-官方',
    capabilities: { data: { models: [] }, isLoading: false },
    actionReady: () => true,
    actionReason: () => undefined,
    actionModel: () => '',
  }),
}))

vi.mock('@/features/voice-tools/user-voice-jobs', () => ({
  ActionUnavailable: () => null,
  DialogueForm: () => null,
  LongTtsForm: () => null,
  MediaTaskForm: () => null,
  TranscriptionForm: () => null,
}))

vi.mock('@/features/voice-tools/workspace-gallery', () => ({
  WorkspaceGallery: () => null,
}))

vi.mock('@/features/playground/components/voice/playground-voice', () => ({
  PlaygroundVoice: () => <div>playground</div>,
}))

vi.mock('../guide', () => ({
  VoiceStudioGuide: () => <div>guide</div>,
}))

vi.mock('../components/voice-profile-panel', () => ({
  VoiceProfilePanel: () => <div>profiles</div>,
}))

vi.mock('../components/voice-character-panel', () => ({
  VoiceCharacterPanel: () => <div>characters</div>,
}))

const i18n = createInstance()

beforeEach(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'zh',
    fallbackLng: false,
    nsSeparator: false,
    resources: { en, zh },
    interpolation: { escapeValue: false },
  })
  window.localStorage.clear()
})

it('scrolls the guide, voice panel and saved-voice cards together', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <VoiceStudio />
      </I18nextProvider>
    </QueryClientProvider>
  )

  const panel = (await screen.findByText('playground')).closest(
    '.overflow-y-auto'
  )
  if (!panel) throw new Error('the single panel is not inside a scroll owner')
  expect(panel).toHaveClass('min-h-0')
  expect(panel).toHaveClass('flex-1')

  // Every block on the page shares the one scroll owner, so a phone can reach
  // the saved-voice cards below the voice panel.
  for (const text of ['guide', 'playground', 'profiles', 'characters']) {
    expect(panel).toContainElement(screen.getByText(text))
  }
  // The task tabs stay pinned above the scrolling area.
  expect(panel).not.toContainElement(
    screen.getByRole('button', { name: '单句合成' })
  )
})
