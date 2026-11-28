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

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:test-sample')
  URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
  vi.restoreAllMocks()
})

function fakeRecording(bytes = 64): File {
  return new File([new Uint8Array(bytes)], 'reference.mp3', {
    type: 'audio/mpeg',
  })
}

function fileInput(): HTMLInputElement {
  return document.querySelector<HTMLInputElement>(
    'input[type=file]'
  ) as HTMLInputElement
}

function mockQuota() {
  return vi.spyOn(apiModule, 'getOfficialCloneQuota').mockResolvedValue({
    account: {
      slots_used: 1,
      slot_limit: 30,
      edits_used: 0,
      edit_limit: 95,
      reset_unix: 0,
    },
    user: { clones: 0, max_clones: 2, ops_30d: 0, max_ops: 5 },
  })
}

function renderDialog(group: string) {
  const onClone = vi.fn(
    async (_form: FormData, _visibility: 'public' | 'private') => true
  )
  const onCloneOfficial = vi.fn(async (_form: FormData) => true)
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={queryClient}>
      <VoiceCloneDialog
        open
        model='eleven-v4'
        group={group}
        onOpenChange={vi.fn()}
        onClone={onClone}
        onCloneOfficial={onCloneOfficial}
      />
    </QueryClientProvider>
  )
  return { onClone, onCloneOfficial, queryClient }
}

async function fillAndSubmit() {
  const user = userEvent.setup()
  fireEvent.change(fileInput(), { target: { files: [fakeRecording()] } })
  await user.type(
    await screen.findByPlaceholderText('e.g. My narrator'),
    'my voice'
  )
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Start cloning' })).toBeEnabled()
  )
  await user.click(screen.getByRole('button', { name: 'Start cloning' }))
  return user
}

describe('clone dialog fields', () => {
  test('official clone sends only the sample, name and visibility', async () => {
    mockQuota()
    const { onCloneOfficial, queryClient } = renderDialog('语音-官方')

    expect(screen.queryByRole('combobox', { name: 'Accent' })).toBeNull()
    expect(screen.queryByText('Purify sample with Audio Isolation')).toBeNull()

    await fillAndSubmit()

    await waitFor(() => expect(onCloneOfficial).toHaveBeenCalledTimes(1))
    const form = onCloneOfficial.mock.calls[0][0] as FormData
    expect(form.get('name')).toBe('my voice')
    expect(form.get('visibility')).toBe('private')
    expect(form.get('language_tag')).toBeNull()
    expect(form.get('gender')).toBeNull()
    expect(form.get('accent')).toBeNull()

    queryClient.clear()
  })

  test('standard clone keeps the provider noise reduction on', async () => {
    mockQuota()
    const { onClone, queryClient } = renderDialog('语音-第三方')

    await fillAndSubmit()

    await waitFor(() => expect(onClone).toHaveBeenCalledTimes(1))
    const form = onClone.mock.calls[0][0] as FormData
    expect(form.get('need_noise_reduction')).toBe('true')
    expect(form.get('language_tag')).toBeNull()
    expect(form.get('gender')).toBeNull()

    queryClient.clear()
  })
})
