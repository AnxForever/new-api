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
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getBYOKAccount,
  listBYOKVoices,
  synthesizeBYOK,
  synthesizeBYOKDialogue,
} from '../api'
import { VoiceBYOK } from '../index'

vi.mock('../api', () => ({
  getBYOKAccount: vi.fn(),
  listBYOKVoices: vi.fn(),
  synthesizeBYOK: vi.fn(),
  synthesizeBYOKDialogue: vi.fn(),
}))

const STORAGE_KEY = 'newapi:elevenlabs:byok-key'
const voices = [{ voice_id: 'voiceTest123', name: 'Test voice' }]

function renderWorkbench() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <VoiceBYOK />
    </QueryClientProvider>
  )
}

const generateButton = () =>
  screen.getByRole('button', { name: /Generate (speech|dialogue)/ })

beforeEach(() => {
  window.localStorage.clear()
  vi.mocked(getBYOKAccount).mockResolvedValue({
    character_count: 0,
    character_limit: 100_000,
    tier: 'creator',
  })
  vi.mocked(listBYOKVoices).mockResolvedValue(voices)
  vi.mocked(synthesizeBYOK).mockReset()
  vi.mocked(synthesizeBYOKDialogue).mockReset()
})

describe('BYOK workbench', () => {
  it('keeps the key form collapsed until it is requested', async () => {
    const user = userEvent.setup()
    renderWorkbench()
    expect(screen.queryByPlaceholderText('sk_...')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Connect your key' }))
    expect(screen.getByPlaceholderText('sk_...')).toBeVisible()
  })

  it('disables generation until a key is connected', () => {
    renderWorkbench()
    expect(
      screen.getByRole('textbox', { name: 'Text to read aloud' })
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Generate speech' })
    ).toBeDisabled()
  })

  it('blocks dialogue when the text has no speaker prefix', async () => {
    window.localStorage.setItem(STORAGE_KEY, 'test-eleven-key')
    const user = userEvent.setup()
    renderWorkbench()
    await user.click(
      screen.getByRole('button', { name: 'Multi-speaker dialogue' })
    )
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Multi-speaker dialogue' }),
      { target: { value: '一段没有角色前缀的文字。' } }
    )
    expect(
      screen.getByText(
        'No line was recognized. Start each line with “Name:” so the text can be read.'
      )
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Generate dialogue' })
    ).toBeDisabled()
  })

  it('enables dialogue once a line has a speaker and a voice', async () => {
    window.localStorage.setItem(STORAGE_KEY, 'test-eleven-key')
    const user = userEvent.setup()
    renderWorkbench()
    await waitFor(() =>
      expect(
        screen.getByRole('combobox', { name: 'Voice' })
      ).not.toHaveAttribute('aria-disabled', 'true')
    )
    await user.click(
      screen.getByRole('button', { name: 'Multi-speaker dialogue' })
    )
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Multi-speaker dialogue' }),
      { target: { value: 'Alice: Hello' } }
    )
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Generate dialogue' })
      ).toBeEnabled()
    )
  })

  it('warns instead of truncating a dialogue over the character limit', async () => {
    window.localStorage.setItem(STORAGE_KEY, 'test-eleven-key')
    const user = userEvent.setup()
    renderWorkbench()
    await user.click(
      screen.getByRole('button', { name: 'Multi-speaker dialogue' })
    )
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Multi-speaker dialogue' }),
      { target: { value: `Alice: ${'好'.repeat(2101)}` } }
    )
    expect(
      screen.getByText('Dialogue is limited to 2000 characters.')
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Generate dialogue' })
    ).toBeDisabled()
    expect(
      screen.getByRole('textbox', { name: 'Multi-speaker dialogue' })
    ).toHaveValue(`Alice: ${'好'.repeat(2101)}`)
  })

  it('locks generation while a request is pending and restores it after failure', async () => {
    window.localStorage.setItem(STORAGE_KEY, 'test-eleven-key')
    const user = userEvent.setup()
    let rejectRequest!: (reason: Error) => void
    vi.mocked(synthesizeBYOK).mockReturnValue(
      new Promise<Blob>((_resolve, reject) => {
        rejectRequest = reject
      })
    )
    renderWorkbench()
    await waitFor(() =>
      expect(
        screen.getByRole('combobox', { name: 'Voice' })
      ).not.toHaveAttribute('aria-disabled', 'true')
    )
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Text to read aloud' }),
      { target: { value: 'Hello' } }
    )
    await waitFor(() => expect(generateButton()).toBeEnabled())
    await user.click(generateButton())
    expect(generateButton()).toBeDisabled()
    await act(async () => rejectRequest(new Error('请求失败，请稍后再试')))
    await waitFor(() => expect(generateButton()).toBeEnabled())
  })
})
