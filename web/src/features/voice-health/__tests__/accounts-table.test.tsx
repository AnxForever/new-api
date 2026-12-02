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
import { render, screen, within } from '@testing-library/react'
import { expect, test } from 'vitest'

import { VoiceAccountsTable } from '../accounts-table'
import type { VoiceAccountCredit } from '../types'

test('shows clone totals and joins account capacity by key while keeping unknown data explicit', () => {
  const account: VoiceAccountCredit = {
    key_id: 'alpha',
    available: true,
    resting: false,
    error: '',
    used: 200,
    limit: 1000,
    remaining: 800,
    reset_unix: 0,
  }

  render(
    <VoiceAccountsTable
      accounts={[
        account,
        { ...account, key_id: 'beta' },
        { ...account, key_id: 'resting', resting: true },
        { ...account, key_id: 'missing' },
      ]}
      reserve={100}
      capacity={[
        {
          key: 'beta',
          used: 24,
          limit: 30,
          reserve: 1,
          edits_used: 60,
          edits_limit: 95,
        },
        {
          key: 'alpha',
          used: 0,
          limit: 30,
          reserve: 1,
          edits_used: null,
          edits_limit: 95,
        },
        { key: 'resting', used: 8, limit: 30, reserve: 1 },
      ]}
      cloneTotals={{ all: 65, active: 50, stowed: 15, owners: 40 }}
    />
  )

  expect(screen.getByText('All clones:')).toHaveTextContent('65')
  expect(screen.getByText('Usable now:')).toHaveTextContent('50')
  expect(screen.getByText('Put away:')).toHaveTextContent('15')

  const first = within(screen.getByRole('row', { name: /alpha/ }))
  expect(first.getByText('Voice slots: 0/30')).toBeVisible()
  expect(first.getByText('Monthly creates/edits: Unknown/95')).toBeVisible()
  const second = within(screen.getByRole('row', { name: /beta/ }))
  expect(second.getByText('Voice slots: 24/30')).toBeVisible()
  expect(second.getByText('Monthly creates/edits: 60/95')).toBeVisible()
  for (const key of ['resting', 'missing']) {
    const row = within(screen.getByRole('row', { name: new RegExp(key) }))
    expect(row.getByText('Unknown')).toBeVisible()
    expect(row.queryByText(/Voice slots:/)).not.toBeInTheDocument()
  }
})
