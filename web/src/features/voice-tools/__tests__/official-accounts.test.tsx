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
import { render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'

import { OfficialAccountsPanel } from '../official-accounts'

vi.mock('../api', () => ({
  getOfficialAccountReport: vi.fn().mockResolvedValue({
    provider: 'fish',
    accounts: [
      { account_id: 'pool-a', label: 'Pool A', state: 'active', clones: 7 },
    ],
  }),
  sweepOfficialAccounts: vi.fn(),
}))

test('Fish mode shows pool status without ElevenLabs account controls', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <OfficialAccountsPanel />
    </QueryClientProvider>
  )

  expect(await screen.findByText('Pool A')).toBeVisible()
  expect(screen.getByText('pool-a')).toBeVisible()
  expect(screen.getByText('active')).toBeVisible()
  expect(screen.getByText('7')).toBeVisible()
  expect(
    screen.queryByRole('button', { name: 'Add an account' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('button', { name: 'Check now' })
  ).not.toBeInTheDocument()
})
