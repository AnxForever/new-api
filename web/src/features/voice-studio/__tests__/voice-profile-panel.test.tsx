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
import { beforeEach, expect, it, vi } from 'vitest'

import { synthesizeSpeech } from '@/features/playground/api'
import en from '@/i18n/locales/en.json'
import zh from '@/i18n/locales/zh.json'
import { api } from '@/lib/api'

import type { VoiceProfile } from '../api'
import { VoiceProfilePanel } from '../components/voice-profile-panel'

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

function makeProfile(overrides: Partial<VoiceProfile> = {}): VoiceProfile {
  return {
    id: 'profile-1',
    name: '小夏 · 温柔',
    voice_id: 'Sarah',
    group: '语音-官方',
    model: 'eleven-v4',
    settings: { stability: 0.4, similarity_boost: 0.8 },
    effects: {},
    dictionary_ids: [],
    tags: '',
    is_default: true,
    created_at: 1730000000,
    updated_at: 1730000000,
    ...overrides,
  }
}

function renderPanel(profiles: VoiceProfile[], request?: Promise<unknown>) {
  const get = vi.spyOn(api, 'get')
  if (request) {
    get.mockReturnValue(request as never)
  } else {
    get.mockResolvedValue({
      data: { success: true, data: profiles },
    } as never)
  }
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <VoiceProfilePanel
          group='语音-官方'
          voiceName='Sarah'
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

it('shows a loading state instead of an empty state while profiles load', () => {
  renderPanel([], new Promise(() => undefined))

  expect(screen.getByRole('status')).toHaveTextContent('加载中...')
  expect(
    screen.queryByText('还没有保存的档案。先在上面调好音色，再保存成档案。')
  ).not.toBeInTheDocument()
})

it('shows a retryable error state when profiles cannot be loaded', async () => {
  renderPanel([], Promise.reject(new Error('offline')))

  expect(await screen.findByRole('alert')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
  expect(
    screen.queryByText('还没有保存的档案。先在上面调好音色，再保存成档案。')
  ).not.toBeInTheDocument()
})

it('lists saved profiles and marks the default', async () => {
  renderPanel([makeProfile()])

  expect(await screen.findByText('小夏 · 温柔')).toBeInTheDocument()
  expect(screen.getByText('默认')).toBeInTheDocument()
  expect(screen.getByText('eleven-v4 · Sarah')).toBeInTheDocument()
})

it('saves the current tuning as a profile', async () => {
  const user = userEvent.setup()
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: { success: true, data: makeProfile() },
  } as never)
  renderPanel([])

  await screen.findByText('还没有保存的档案。先在上面调好音色，再保存成档案。')
  await user.click(screen.getByRole('button', { name: '保存当前设置' }))

  await waitFor(() => expect(post).toHaveBeenCalledTimes(1))
  expect(post).toHaveBeenCalledWith('/api/user/voice-profiles', {
    name: 'Sarah',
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
    tags: '',
    is_default: true,
  })
})

it('self-checks a profile with its stored settings', async () => {
  const user = userEvent.setup()
  vi.mocked(synthesizeSpeech).mockResolvedValue(new Blob(['mp3']))
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn(() => 'blob:check'),
  })
  renderPanel([makeProfile()])

  await screen.findByText('小夏 · 温柔')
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
