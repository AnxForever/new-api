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
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { toast } from 'sonner'
import { beforeEach, expect, it, vi } from 'vitest'

import { synthesizeSpeech } from '@/features/playground/api'
import en from '@/i18n/locales/en.json'
import zh from '@/i18n/locales/zh.json'
import { api } from '@/lib/api'

import type { VoiceCharacter } from '../api'
import { VoiceCharacterPanel } from '../components/voice-character-panel'

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

vi.mock('@/features/playground/api', () => ({
  synthesizeSpeech: vi.fn(),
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
  vi.restoreAllMocks()
  vi.mocked(synthesizeSpeech).mockReset()
})

function makeCharacter(
  overrides: Partial<VoiceCharacter> = {}
): VoiceCharacter {
  return {
    id: 'char-1',
    name: '小夏',
    voice_id: 'Sarah',
    group: '语音-官方',
    model: 'eleven-v4',
    settings: { stability: 0.4, similarity_boost: 0.8 },
    effects: {},
    dictionary_ids: [],
    created_at: 1730000000,
    updated_at: 1730000000,
    ...overrides,
  }
}

function renderPanel(characters: VoiceCharacter[], request?: Promise<unknown>) {
  const get = vi.spyOn(api, 'get')
  if (request) {
    get.mockReturnValue(request as never)
  } else {
    get.mockResolvedValue({
      data: { success: true, data: characters },
    } as never)
  }
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <VoiceCharacterPanel
          group='语音-官方'
          config={{
            model: 'eleven-v4',
            voiceId: 'Sarah',
            autoSpeak: false,
            settings: {
              stability: 0.4,
              similarityBoost: 0.8,
              style: 0.1,
              useSpeakerBoost: true,
              speed: 0.95,
              pitch: 0,
              vol: 1,
            },
            speechFilter: 'all',
            pronunciations: [],
            segmentChars: 200,
            segmentationMode: 'auto',
          }}
        />
      </I18nextProvider>
    </QueryClientProvider>
  )
}

it('shows a loading state instead of an empty state while characters load', () => {
  renderPanel([], new Promise(() => undefined))

  expect(screen.getByRole('status')).toHaveTextContent('加载中...')
  expect(
    screen.queryByText(
      '还没有角色。先在上面调好音色，再用你在聊天客户端里用的名字保存。'
    )
  ).not.toBeInTheDocument()
})

it('shows a retryable error state when characters cannot be loaded', async () => {
  renderPanel([], Promise.reject(new Error('offline')))

  expect(await screen.findByRole('alert')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
  expect(
    screen.queryByText(
      '还没有角色。先在上面调好音色，再用你在聊天客户端里用的名字保存。'
    )
  ).not.toBeInTheDocument()
})

it('lists saved characters with their bound voice', async () => {
  renderPanel([makeCharacter()])

  expect(await screen.findByText('小夏')).toBeInTheDocument()
  expect(screen.getByText('eleven-v4 · Sarah')).toBeInTheDocument()
})

it('saves the current tuning under the typed character name', async () => {
  const user = userEvent.setup()
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: { success: true, data: makeCharacter() },
  } as never)
  renderPanel([])

  await screen.findByText(
    '还没有角色。先在上面调好音色，再用你在聊天客户端里用的名字保存。'
  )
  await user.type(screen.getByLabelText('角色名'), '小夏')
  await user.click(screen.getByRole('button', { name: '保存为角色' }))

  await waitFor(() => expect(post).toHaveBeenCalledTimes(1))
  expect(post).toHaveBeenCalledWith('/api/user/voice-characters', {
    name: '小夏',
    voice_id: 'Sarah',
    group: '语音-官方',
    model: 'eleven-v4',
    settings: {
      stability: 0.4,
      similarity_boost: 0.8,
      style: 0.1,
      use_speaker_boost: true,
      speed: 0.95,
      pitch: 0,
      vol: 1,
    },
    effects: {},
    dictionary_ids: [],
  })
})

it('refuses to save without a character name', async () => {
  const user = userEvent.setup()
  const post = vi.spyOn(api, 'post')
  renderPanel([])

  await screen.findByRole('button', { name: '保存为角色' })
  await user.click(screen.getByRole('button', { name: '保存为角色' }))

  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('请先填角色名'))
  expect(post).not.toHaveBeenCalled()
})

it('self-checks a character with its stored voice and tuning', async () => {
  const user = userEvent.setup()
  vi.mocked(synthesizeSpeech).mockResolvedValue(new Blob(['mp3']))
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn(() => 'blob:check'),
    revokeObjectURL: vi.fn(),
  })
  renderPanel([makeCharacter()])

  await screen.findByText('小夏')
  await user.click(screen.getByRole('button', { name: '自检' }))

  await waitFor(() => expect(synthesizeSpeech).toHaveBeenCalledTimes(1))
  expect(synthesizeSpeech).toHaveBeenCalledWith(
    'eleven-v4',
    expect.stringContaining('音色自检'),
    'Sarah',
    { stability: 0.4, similarityBoost: 0.8 },
    undefined,
    undefined,
    '语音-官方',
    [],
    undefined
  )
})
