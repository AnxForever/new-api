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
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest'

import { STATUS_QUERY_KEY } from '@/lib/status-query'
import { useNotificationStore } from '@/stores/notification-store'

import { AnnouncementPopup } from '../announcement-popup'

const newest = {
  id: 2,
  content: 'Cantonese now needs eleven-v3, eleven-v4 or eleven-v4-turbo',
  publishDate: '2026-11-27T00:00:00Z',
  type: 'success',
}

const older = {
  id: 1,
  content: 'Older announcement',
  publishDate: '2026-11-18T00:00:00Z',
  type: 'default',
}

// jsdom lacks the Web Animations API the dialog's scroll area polls for.
const getAnimationsDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'getAnimations'
)

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'getAnimations', {
    configurable: true,
    value: () => [],
  })
})

afterAll(() => {
  if (getAnimationsDescriptor) {
    Object.defineProperty(
      HTMLElement.prototype,
      'getAnimations',
      getAnimationsDescriptor
    )
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, 'getAnimations')
  }
})

function renderPopup(
  announcements = [newest, older],
  enabled = true,
  announcementId?: string
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(STATUS_QUERY_KEY, {
    announcements_enabled: enabled,
    announcements,
  })
  client.setQueryData(['notice'], { success: true, data: '' })

  return render(
    <QueryClientProvider client={client}>
      <AnnouncementPopup announcementId={announcementId} />
    </QueryClientProvider>
  )
}

afterEach(() => {
  useNotificationStore.setState(useNotificationStore.getInitialState(), true)
  window.localStorage.clear()
})

test('shows the newest unread announcement on load', async () => {
  renderPopup()

  expect(await screen.findByText(newest.content)).toBeInTheDocument()
  expect(screen.queryByText(older.content)).not.toBeInTheDocument()
})

test('closing marks only the shown announcement read and does not chain the older one', async () => {
  renderPopup()

  await userEvent.click(await screen.findByRole('button', { name: 'Got it' }))

  await waitFor(() =>
    expect(screen.queryByText(newest.content)).not.toBeInTheDocument()
  )
  expect(useNotificationStore.getState().readAnnouncementKeys).toContain('id:2')
  expect(useNotificationStore.getState().readAnnouncementKeys).not.toContain(
    'id:1'
  )
  expect(screen.queryByText(older.content)).not.toBeInTheDocument()
})

test('stays closed when the newest announcement was already read', async () => {
  useNotificationStore.setState({
    readAnnouncementKeys: ['id:2'],
  })

  renderPopup()

  await waitFor(() =>
    expect(screen.queryByText(newest.content)).not.toBeInTheDocument()
  )
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

test('stays closed when announcements are disabled', async () => {
  renderPopup([newest], false)

  await waitFor(() =>
    expect(screen.queryByText(newest.content)).not.toBeInTheDocument()
  )
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

test('shows only the configured announcement and stays closed after dismissal', async () => {
  renderPopup([newest, older], true, '1')

  expect(await screen.findByText(older.content)).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Got it' }))

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.queryByText(newest.content)).not.toBeInTheDocument()
})

test('stays closed when the configured announcement is missing', () => {
  renderPopup([newest, older], true, '3')

  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})
