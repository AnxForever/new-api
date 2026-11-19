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
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'

import { synthesizeBYOK, synthesizeBYOKDialogue } from '../api'
import { BYOKDialogue } from '../dialogue-panel'

vi.mock('../api', () => ({
  synthesizeBYOK: vi.fn(),
  synthesizeBYOKDialogue: vi.fn(),
}))

const voices = [{ voice_id: 'voiceTest123', name: 'Test voice' }]

beforeEach(() => {
  vi.mocked(synthesizeBYOK).mockReset()
  vi.mocked(synthesizeBYOKDialogue).mockReset()
})

it('disables audition and generation when a script has no connected key', () => {
  render(<BYOKDialogue apiKey='' voices={voices} />)
  fireEvent.change(
    screen.getByRole('textbox', { name: 'Multi-speaker dialogue' }),
    {
      target: { value: 'Alice: Hello' },
    }
  )
  expect(screen.getByRole('button', { name: 'Listen' })).toBeDisabled()
  expect(
    screen.getByRole('button', { name: 'Generate dialogue' })
  ).toBeDisabled()
})

it('disables audition and generation when the account has no available voices', () => {
  render(<BYOKDialogue apiKey='test-only-key' voices={[]} />)
  fireEvent.change(
    screen.getByRole('textbox', { name: 'Multi-speaker dialogue' }),
    {
      target: { value: 'Alice: Hello' },
    }
  )
  expect(screen.getByRole('button', { name: 'Listen' })).toBeDisabled()
  expect(
    screen.getByRole('button', { name: 'Generate dialogue' })
  ).toBeDisabled()
})

it('explains a script whose lines have no speaker prefix', () => {
  render(<BYOKDialogue apiKey='test-only-key' voices={voices} />)
  fireEvent.change(
    screen.getByRole('textbox', { name: 'Multi-speaker dialogue' }),
    { target: { value: '一段没有角色前缀的普通文字。' } }
  )
  expect(
    screen.getByText(
      'No line was recognized. Start each line with “Name:” so the text can be read.'
    )
  ).toBeVisible()
})

it('enables both actions after a script gets an available speaker voice', async () => {
  const user = userEvent.setup()
  render(<BYOKDialogue apiKey='test-only-key' voices={voices} />)
  expect(
    screen.getByRole('button', { name: 'Generate dialogue' })
  ).toBeDisabled()
  await user.type(
    screen.getByRole('textbox', { name: 'Multi-speaker dialogue' }),
    'Alice: Hello'
  )
  expect(screen.getByRole('button', { name: 'Listen' })).toBeEnabled()
  expect(
    screen.getByRole('button', { name: 'Generate dialogue' })
  ).toBeEnabled()
})

it('allows exactly 2000 dialogue characters and blocks a longer scene', () => {
  render(<BYOKDialogue apiKey='test-only-key' voices={voices} />)
  const script = screen.getByRole('textbox', { name: 'Multi-speaker dialogue' })
  fireEvent.change(script, { target: { value: `Alice: ${'好'.repeat(2000)}` } })
  expect(
    screen.getByRole('button', { name: 'Generate dialogue' })
  ).toBeEnabled()
  fireEvent.change(script, { target: { value: `Alice: ${'好'.repeat(2001)}` } })
  expect(
    screen.getByRole('button', { name: 'Generate dialogue' })
  ).toBeDisabled()
})

it.each(['audition', 'dialogue'] as const)(
  'blocks both actions during a pending %s and restores them after failure',
  async (operation) => {
    const user = userEvent.setup()
    let rejectRequest!: (reason: Error) => void
    const pending = new Promise<Blob>((_resolve, reject) => {
      rejectRequest = reject
    })
    const request =
      operation === 'audition' ? synthesizeBYOK : synthesizeBYOKDialogue
    vi.mocked(request).mockReturnValue(pending)
    render(<BYOKDialogue apiKey='test-only-key' voices={voices} />)
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Multi-speaker dialogue' }),
      {
        target: { value: 'Alice: Hello' },
      }
    )
    await user.click(
      screen.getByRole('button', {
        name: operation === 'audition' ? 'Listen' : 'Generate dialogue',
      })
    )
    expect(screen.getByRole('button', { name: 'Listen' })).toBeDisabled()
    expect(
      screen.getByRole('button', { name: 'Generate dialogue' })
    ).toBeDisabled()
    await act(async () => rejectRequest(new Error('请求失败，请稍后再试')))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Listen' })).toBeEnabled()
    )
    expect(
      screen.getByRole('button', { name: 'Generate dialogue' })
    ).toBeEnabled()
  }
)
