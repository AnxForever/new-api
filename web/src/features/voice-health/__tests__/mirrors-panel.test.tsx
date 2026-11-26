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
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { toast } from 'sonner'
import { beforeEach, expect, it, vi } from 'vitest'

import en from '@/i18n/locales/en.json'
import zh from '@/i18n/locales/zh.json'

import {
  createVoiceMirror,
  getVoiceMirrorReport,
  removeVoiceMirror,
} from '../api'
import { VoiceMirrorsPanel } from '../mirrors-panel'
import type { VoiceMirrorReport, VoiceMirrorVoice } from '../types'

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), info: vi.fn(), error: vi.fn() },
}))

vi.mock('../api', () => ({
  createVoiceMirror: vi.fn(),
  getVoiceMirrorReport: vi.fn(),
  removeVoiceMirror: vi.fn(),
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
  vi.mocked(getVoiceMirrorReport).mockReset()
  vi.mocked(removeVoiceMirror).mockReset()
  vi.mocked(createVoiceMirror).mockReset()
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.info).mockReset()
})

function makeVoice(
  overrides: Partial<VoiceMirrorVoice> = {}
): VoiceMirrorVoice {
  return {
    voice_id: 'voice-1',
    name: '小夏',
    category: 'professional',
    holder: 'ab12cd34',
    mirrorable: true,
    mirrored: ['cd34ef56'],
    ...overrides,
  }
}

function makeReport(
  overrides: Partial<VoiceMirrorReport> = {}
): VoiceMirrorReport {
  return { accounts: [], voices: [], official_error: '', ...overrides }
}

function renderPanel(report: VoiceMirrorReport) {
  vi.mocked(getVoiceMirrorReport).mockResolvedValue(report)
  renderWithClient()
}

function renderWithClient() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <VoiceMirrorsPanel />
      </I18nextProvider>
    </QueryClientProvider>
  )
}

async function confirmRemoval(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: '移除副本' }))
  const dialog = await screen.findByRole('alertdialog')
  await user.click(within(dialog).getByRole('button', { name: '移除副本' }))
}

it('warns that the list may be incomplete instead of the all-clear sentence when the official listing failed', async () => {
  renderPanel(makeReport({ official_error: 'upstream 500' }))

  expect(
    await screen.findByText(
      '刚刚没能读取官方音色列表，这份清单可能不完整。请稍候一分钟再试。'
    )
  ).toBeInTheDocument()
  expect(
    screen.queryByText('所有音色都能在多个账号上出声。')
  ).not.toBeInTheDocument()
})

it('shows the all-clear sentence when the official listing was read and no voice is limited to one account', async () => {
  renderPanel(makeReport())

  expect(
    await screen.findByText('所有音色都能在多个账号上出声。')
  ).toBeInTheDocument()
  expect(
    screen.queryByText(
      '刚刚没能读取官方音色列表，这份清单可能不完整。请稍候一分钟再试。'
    )
  ).not.toBeInTheDocument()
})

it('shows the load error instead of the all-clear sentence when the report cannot be read', async () => {
  vi.mocked(getVoiceMirrorReport).mockRejectedValue(new Error('渠道不可用'))
  renderWithClient()

  expect(await screen.findByText('渠道不可用')).toBeInTheDocument()
  expect(
    screen.queryByText('所有音色都能在多个账号上出声。')
  ).not.toBeInTheDocument()
})

it('shows the translated Professional label for a professional voice', async () => {
  renderPanel(makeReport({ voices: [makeVoice()] }))

  expect(await screen.findByText('小夏')).toBeInTheDocument()
  expect(screen.getByText('专业')).toBeInTheDocument()
})

it('names the account that took the copy', async () => {
  const user = userEvent.setup()
  vi.mocked(createVoiceMirror).mockResolvedValue({
    voice_id: 'voice-1',
    mirrored: true,
    key_id: 'cd34ef56',
  })
  renderPanel(makeReport({ voices: [makeVoice()] }))

  await user.click(
    await screen.findByRole('button', { name: '复制到另一账号' })
  )

  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith('副本已复制到另一个账号。', {
      description: '账号 cd34ef56',
    })
  )
})

it('does not report a copy when the adapter only found one that already existed', async () => {
  const user = userEvent.setup()
  vi.mocked(createVoiceMirror).mockResolvedValue({
    voice_id: 'voice-1',
    mirrored: false,
    reason: '另一个可用账号都已有副本',
  })
  renderPanel(makeReport({ voices: [makeVoice()] }))

  await user.click(
    await screen.findByRole('button', { name: '复制到另一账号' })
  )

  await waitFor(() =>
    expect(toast.info).toHaveBeenCalledWith('没有账号能接收副本。', {
      description: '另一个可用账号都已有副本',
    })
  )
  expect(toast.success).not.toHaveBeenCalled()
})

it('tells the user there was no copy to remove when the adapter removed nothing', async () => {
  const user = userEvent.setup()
  vi.mocked(removeVoiceMirror).mockResolvedValue({
    voice_id: 'voice-1',
    removed: [],
  })
  renderPanel(makeReport({ voices: [makeVoice()] }))

  await confirmRemoval(user)

  await waitFor(() =>
    expect(toast.info).toHaveBeenCalledWith('没有可移除的副本。')
  )
  expect(toast.success).not.toHaveBeenCalled()
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '复制到另一账号' })).toBeEnabled()
  )
})

it('reports success when the adapter removed a copy', async () => {
  const user = userEvent.setup()
  vi.mocked(removeVoiceMirror).mockResolvedValue({
    voice_id: 'voice-1',
    removed: ['cd34ef56'],
  })
  renderPanel(makeReport({ voices: [makeVoice()] }))

  await confirmRemoval(user)

  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith('副本已移除。')
  )
  expect(toast.info).not.toHaveBeenCalled()
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '复制到另一账号' })).toBeEnabled()
  )
})
