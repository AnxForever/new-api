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
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'

import { TicketDrawer } from '../components/ticket-drawer'
import type { SupportTicket } from '../types'

const question =
  'How do I open the custom voice cloning page and where is the entry point hidden?'

function makeTicket(overrides: Partial<SupportTicket> = {}): SupportTicket {
  return {
    id: 'ticket-1',
    user_id: 42,
    status: 'open',
    question,
    answer_snapshot: 'Open Voice Studio from the sidebar.',
    sources: JSON.stringify([{ id: 'voice-clone', title: 'Clone a voice' }]),
    attachments: JSON.stringify(['42/a.png', '42/b.png']),
    resolution: '',
    resolved_by: 0,
    created_at: 1730000000,
    updated_at: 1730000000,
    resolved_at: 0,
    ...overrides,
  }
}

const queryClients: QueryClient[] = []

function renderDrawer(
  ticket: SupportTicket,
  options: { onResolved?: () => void } = {}
) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  })
  queryClients.push(queryClient)
  const onResolved = options.onResolved ?? vi.fn()
  render(
    <QueryClientProvider client={queryClient}>
      <TicketDrawer
        ticket={ticket}
        open
        onOpenChange={() => undefined}
        onResolved={onResolved}
      />
    </QueryClientProvider>
  )
  return { onResolved }
}

let clipboardWrite: ReturnType<typeof vi.fn>

// userEvent.setup() installs its own clipboard stub, so ours must be applied
// after it to observe the component's writeText call.
function installClipboard() {
  clipboardWrite = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboardWrite },
  })
  return clipboardWrite
}

afterEach(() => {
  for (const client of queryClients) client.clear()
  queryClients.length = 0
  vi.restoreAllMocks()
})

describe('TicketDrawer', () => {
  it('labels the resolution as a reply visible to its requester', () => {
    renderDrawer(makeTicket({ attachments: '[]' }))

    const reply = screen.getByRole('textbox', { name: 'Reply to user' })
    expect(reply).toHaveAccessibleDescription(
      'This reply will be shown to the user who submitted this ticket. Do not include internal notes or credentials.'
    )
    expect(
      screen.getByRole('button', { name: 'Send reply and resolve' })
    ).toBeDisabled()
    expect(
      screen.getByRole('button', { name: 'Copy knowledge draft' })
    ).toBeVisible()
  })

  it('copies a knowledge draft without review fields', async () => {
    const user = userEvent.setup()
    const writeText = installClipboard()
    renderDrawer(makeTicket())

    await user.type(
      screen.getByRole('textbox', { name: 'Reply to user' }),
      'Open Voice Studio, then choose Clone voice.'
    )
    await user.click(
      screen.getByRole('button', { name: 'Copy knowledge draft' })
    )

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    const payload = JSON.parse(String(writeText.mock.calls[0][0]))
    expect(payload).toMatchObject({
      title: question.slice(0, 40),
      content: 'Open Voice Studio, then choose Clone voice.',
      kind: 'troubleshooting',
      source_url: '',
      revision: 1,
      keywords: [],
    })
    expect(payload.id).toMatch(/^kb_/)
    expect(payload).not.toHaveProperty('reviewed_at')
    expect(payload).not.toHaveProperty('reviewed_hash')
  })

  it('resolves the ticket with the typed resolution', async () => {
    const user = userEvent.setup()
    const post = vi
      .spyOn(api, 'post')
      .mockResolvedValue({ data: { success: true, message: '' } })
    const { onResolved } = renderDrawer(makeTicket())

    await user.type(
      screen.getByRole('textbox', { name: 'Reply to user' }),
      'Added a link in the docs.'
    )
    await user.click(
      screen.getByRole('button', { name: 'Send reply and resolve' })
    )

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1))
    expect(post).toHaveBeenCalledWith(
      '/api/assistant/support/tickets/ticket-1/resolve',
      { resolution: 'Added a link in the docs.' }
    )
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
  })

  it('keeps the resolve action disabled until a resolution is written', () => {
    renderDrawer(makeTicket())

    expect(
      screen.getByRole('button', { name: 'Send reply and resolve' })
    ).toBeDisabled()
  })

  it('fetches screenshots with the dashboard credentials instead of a bare img src', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({
      data: new Blob([new Uint8Array([137, 80, 78, 71])], {
        type: 'image/png',
      }),
    } as never)
    const createObjectURL = vi.fn(() => 'blob:screenshot')
    vi.spyOn(URL, 'createObjectURL').mockImplementation(createObjectURL)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)

    renderDrawer(makeTicket())

    await waitFor(() => expect(get).toHaveBeenCalled())
    expect(get).toHaveBeenCalledWith(
      '/api/assistant/support/tickets/ticket-1/attachments/0',
      expect.objectContaining({ responseType: 'blob' })
    )
    await waitFor(() =>
      // The fixture has two screenshots, so both are fetched and object-URLed.
      expect(createObjectURL).toHaveBeenCalledTimes(2)
    )
  })

  it('shows an inline hint when the clipboard rejects the write', async () => {
    const user = userEvent.setup()
    const writeText = installClipboard()
    writeText.mockRejectedValueOnce(new Error('denied'))
    renderDrawer(makeTicket())

    await user.click(
      screen.getByRole('button', { name: 'Copy knowledge draft' })
    )

    expect(
      await screen.findByText('Could not copy the draft. Copy it manually.')
    ).toBeInTheDocument()
  })
})
