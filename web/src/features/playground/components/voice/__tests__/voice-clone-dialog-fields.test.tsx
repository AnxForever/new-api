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

function mockFishQuota() {
  return vi.spyOn(apiModule, 'getOfficialCloneQuota').mockResolvedValue({
    provider: 'fish',
    account: {
      slots_used: 121,
      slot_limit: -1,
      edits_used: 0,
      edit_limit: -1,
      reset_unix: 0,
    },
    user: { clones: 0, max_clones: 2, ops_30d: 0, max_ops: 5 },
  })
}

function renderDialog(group: string) {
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
        onCloneOfficial={onCloneOfficial}
      />
    </QueryClientProvider>
  )
  return { onCloneOfficial, queryClient }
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
  test('Fish quota does not present unknown account limits as zero', async () => {
    mockFishQuota()
    const { onCloneOfficial, queryClient } = renderDialog('语音-官方')

    expect(await screen.findByText(/Fish does not publish/)).toBeInTheDocument()
    expect(screen.queryByText(/Slots left:/)).toBeNull()
    expect(
      screen.queryByText(/Official clones are used up this month/)
    ).toBeNull()
    await fillAndSubmit()
    await waitFor(() => expect(onCloneOfficial).toHaveBeenCalledTimes(1))

    queryClient.clear()
  })

  test('official clone sends the sample, name, labels and visibility', async () => {
    mockQuota()
    const { onCloneOfficial, queryClient } = renderDialog('语音-官方')

    expect(screen.getByRole('combobox', { name: 'Accent' })).toBeInTheDocument()
    expect(screen.queryByText('Purify sample with Audio Isolation')).toBeNull()

    await fillAndSubmit()

    await waitFor(() => expect(onCloneOfficial).toHaveBeenCalledTimes(1))
    const form = onCloneOfficial.mock.calls[0][0] as FormData
    expect(form.get('name')).toBe('my voice')
    expect(form.get('visibility')).toBe('private')
    expect(form.get('language_tag')).toBe('Chinese')
    expect(form.get('gender')).toBe('Female')
    expect(form.get('accent')).toBeNull()

    queryClient.clear()
  })

  test('selected language, gender and accent are forwarded to the clone', async () => {
    mockQuota()
    const { onCloneOfficial, queryClient } = renderDialog('语音-官方')
    const user = userEvent.setup()

    await user.click(screen.getByRole('combobox', { name: 'Language' }))
    await user.click(await screen.findByRole('option', { name: 'English' }))
    await user.click(screen.getByRole('combobox', { name: 'Gender' }))
    await user.click(await screen.findByRole('option', { name: 'Male' }))
    await user.click(screen.getByRole('combobox', { name: 'Accent' }))
    await user.click(
      await screen.findByRole('option', { name: 'American accent' })
    )
    await fillAndSubmit()

    await waitFor(() => expect(onCloneOfficial).toHaveBeenCalledTimes(1))
    const form = onCloneOfficial.mock.calls[0][0] as FormData
    expect(form.get('language_tag')).toBe('English')
    expect(form.get('gender')).toBe('Male')
    expect(form.get('accent')).toBe('american')

    queryClient.clear()
  })

  test('retired third-party group still creates an official clone with labels', async () => {
    mockQuota()
    const { onCloneOfficial, queryClient } = renderDialog('语音-第三方')

    await fillAndSubmit()

    await waitFor(() => expect(onCloneOfficial).toHaveBeenCalledTimes(1))
    const form = onCloneOfficial.mock.calls[0][0] as FormData
    expect(form.get('need_noise_reduction')).toBeNull()
    expect(form.get('language_tag')).toBe('Chinese')
    expect(form.get('gender')).toBe('Female')

    queryClient.clear()
  })
})
