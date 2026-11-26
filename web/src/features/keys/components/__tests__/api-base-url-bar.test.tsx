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
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { STATUS_QUERY_KEY, type StatusData } from '@/lib/status-query'

import { ApiBaseUrlBar } from '../api-base-url-bar'

let client: QueryClient

beforeEach(() => {
  localStorage.clear()
  client = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  })
})

afterEach(() => {
  cleanup()
  client.clear()
  localStorage.clear()
})

function renderBar(status: StatusData) {
  client.setQueryData(STATUS_QUERY_KEY, status)
  return render(
    <QueryClientProvider client={client}>
      <ApiBaseUrlBar />
    </QueryClientProvider>
  )
}

it('shows the primary base URL with a one-click copy', async () => {
  const user = userEvent.setup()
  const writeText = vi.spyOn(navigator.clipboard, 'writeText')
  renderBar({
    api_info_enabled: true,
    api_info: [
      {
        route: 'Global',
        description: 'Worldwide access',
        url: 'https://api.example.com/v1',
        color: 'blue',
      },
    ],
  })

  expect(screen.getByText('https://api.example.com/v1')).toBeVisible()
  expect(screen.queryByRole('button', { name: /more addresses/ })).toBeNull()

  await user.click(
    screen.getByRole('button', {
      name: 'Copy API URL: https://api.example.com/v1',
    })
  )
  expect(writeText).toHaveBeenCalledWith('https://api.example.com/v1')
})

it('keeps extra routes behind a count and copies the chosen one', async () => {
  const user = userEvent.setup()
  const writeText = vi.spyOn(navigator.clipboard, 'writeText')
  renderBar({
    api_info_enabled: true,
    api_info: [
      {
        route: 'Global',
        description: 'Worldwide access',
        url: 'https://api.example.com/v1',
        color: 'blue',
      },
      {
        route: 'Asia',
        description: 'Regional access',
        url: 'https://asia.example.com/v1',
        color: 'green',
      },
    ],
  })

  await user.click(screen.getByRole('button', { name: '1 more addresses' }))
  const list = await screen.findByRole('list')
  expect(within(list).getByText('https://asia.example.com/v1')).toBeVisible()
  expect(within(list).getByText('Regional access')).toBeVisible()

  await user.click(
    within(list).getByRole('button', {
      name: 'Copy API URL: https://asia.example.com/v1',
    })
  )
  expect(writeText).toHaveBeenCalledWith('https://asia.example.com/v1')
})

it('falls back to the current origin when no route is configured', () => {
  renderBar({ api_info_enabled: true, api_info: [] })

  expect(screen.getByText(window.location.origin)).toBeVisible()
  expect(
    screen.getByRole('button', {
      name: `Copy API URL: ${window.location.origin}`,
    })
  ).toBeVisible()
})
