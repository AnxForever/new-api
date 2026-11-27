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
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import * as apiModule from '../../../api'
import { VoiceCloneDialog } from '../voice-clone-dialog'

// jsdom has no object-URL implementation; the dialog creates one per sample.
beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:test-sample')
  URL.revokeObjectURL = vi.fn()
})

const officialGroup = '语音-官方'

function fakeRecording(bytes = 64): File {
  return {
    name: 'reference.mp3',
    size: bytes,
    type: 'audio/mpeg',
    arrayBuffer: async () => new Uint8Array(bytes).buffer,
  } as unknown as File
}

function mockQuota() {
  return vi.spyOn(apiModule, 'getOfficialCloneQuota').mockResolvedValue({
    account: { slots_used: 1, slot_limit: 30, edits_used: 0, edit_limit: 95, reset_unix: 0 },
    user: { clones: 0, max_clones: 2, ops_30d: 0, max_ops: 5 },
  })
}

function renderDialog(onCloneOfficial = vi.fn()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={queryClient}>
      <VoiceCloneDialog
        open
        model='eleven-v4'
        group={officialGroup}
        onOpenChange={vi.fn()}
        onClone={vi.fn()}
        onCloneOfficial={onCloneOfficial}
      />
    </QueryClientProvider>
  )
  return { onCloneOfficial, queryClient }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('official clone accent label', () => {
  test('submits the chosen accent with the official clone', async () => {
    mockQuota()
    const user = userEvent.setup()
    const { onCloneOfficial, queryClient } = renderDialog()

    fireEvent.change(document.querySelector<HTMLInputElement>('input[type=file]') as HTMLInputElement, {
      target: { files: [fakeRecording()] },
    })
    await user.type(
      await screen.findByPlaceholderText('e.g. My narrator'),
      '带口音的音色'
    )

    await user.click(await screen.findByRole('combobox', { name: 'Accent' }))
    await user.click(await screen.findByRole('option', { name: 'British accent' }))

    await user.click(screen.getByRole('button', { name: 'Start cloning' }))

    await waitFor(() => expect(onCloneOfficial).toHaveBeenCalledTimes(1))
    const form = onCloneOfficial.mock.calls[0][0] as FormData
    expect(form.get('accent')).toBe('british')
    expect(form.get('language_tag')).toBe('Chinese')
    expect(form.get('gender')).toBe('Female')

    queryClient.clear()
  })

  test('leaves the accent out when none is chosen', async () => {
    mockQuota()
    const user = userEvent.setup()
    const { onCloneOfficial, queryClient } = renderDialog()

    fireEvent.change(document.querySelector<HTMLInputElement>('input[type=file]') as HTMLInputElement, {
      target: { files: [fakeRecording()] },
    })
    await user.type(
      await screen.findByPlaceholderText('e.g. My narrator'),
      '不带口音的音色'
    )
    await user.click(screen.getByRole('button', { name: 'Start cloning' }))

    await waitFor(() => expect(onCloneOfficial).toHaveBeenCalledTimes(1))
    const form = onCloneOfficial.mock.calls[0][0] as FormData
    expect(form.get('accent')).toBeNull()

    queryClient.clear()
  })
})
