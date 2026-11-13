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

import { TranscriptsPanel } from '../components/transcripts-panel'
import type { AssistantTranscript } from '../types'

const transcript: AssistantTranscript = {
  id: 1,
  user_id: 7,
  username: 'alice',
  turn_id: 'turn-1',
  conversation_id: 'conv-1',
  question: 'How do I create a key?',
  answer: 'Open the Keys page and click Create.',
  sources: JSON.stringify(['keys-guide']),
  tools: JSON.stringify(['list_my_api_keys']),
  finish_reason: 'stop',
  latency_ms: 812,
  created_at: 1730000000,
  feedback_verdict: 'solved',
}

const queryClients: QueryClient[] = []

function renderPanel() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  queryClients.push(queryClient)
  render(
    <QueryClientProvider client={queryClient}>
      <TranscriptsPanel />
    </QueryClientProvider>
  )
  return queryClient
}

function mockPage(items: AssistantTranscript[]) {
  return vi.spyOn(api, 'get').mockResolvedValue({
    data: {
      success: true,
      data: { items, total: items.length, page: 1, page_size: 20 },
    },
  })
}

afterEach(() => {
  for (const client of queryClients) client.clear()
  queryClients.length = 0
  vi.restoreAllMocks()
})

describe('TranscriptsPanel', () => {
  it('lists stored turns and opens the full record', async () => {
    const get = mockPage([transcript])
    renderPanel()

    expect(await screen.findByText('alice (#7)')).toBeTruthy()
    expect(screen.getByText('How do I create a key?')).toBeTruthy()
    expect(screen.getByText('Completed')).toBeTruthy()
    expect(screen.getByText('Solved')).toBeTruthy()

    const firstCall = get.mock.calls[0]
    expect(firstCall[0]).toBe('/api/assistant/support/transcripts')
    const params = firstCall[1]?.params as Record<string, unknown>
    expect(params.p).toBe(1)
    expect(params.page_size).toBe(20)
    expect(typeof params.start_timestamp).toBe('number')

    await userEvent.click(screen.getByText('How do I create a key?'))

    expect(await screen.findByText('Conversation record')).toBeTruthy()
    expect(
      screen.getAllByText('Open the Keys page and click Create.').length
    ).toBeGreaterThan(0)
    expect(screen.getByText('conv-1')).toBeTruthy()
    expect(screen.getByText('keys-guide')).toBeTruthy()
  })

  it('sends the keyword and verdict filters on search', async () => {
    const get = mockPage([])
    renderPanel()

    await waitFor(() => expect(get).toHaveBeenCalled())
    await userEvent.type(
      screen.getByPlaceholderText('Search question or answer'),
      'balance'
    )
    await userEvent.click(screen.getByRole('button', { name: 'Search' }))

    await waitFor(() => {
      const last = get.mock.calls.at(-1)
      const params = last?.[1]?.params as Record<string, unknown>
      expect(params.keyword).toBe('balance')
    })
    expect(await screen.findByText('No conversation records found.')).toBeTruthy()
  })
})
