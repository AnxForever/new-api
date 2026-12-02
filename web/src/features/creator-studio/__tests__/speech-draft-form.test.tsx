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
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'

import { CreatorSpeechDraftForm } from '../speech-draft-form'

async function renderForm(
  suggestions?: readonly { label: string; text: string }[]
) {
  const root = createRootRoute({
    component: () => <CreatorSpeechDraftForm suggestions={suggestions} />,
  })
  const editor = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio',
    validateSearch: (search) => search,
  })
  const router = createRouter({
    routeTree: root.addChildren([editor]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  render(<RouterProvider router={router} />)
  return router
}

test('passes multiline text to the speech editor with a plain Enter', async () => {
  const scroll = vi
    .spyOn(window, 'scrollTo')
    .mockImplementation(() => undefined)
  try {
    const user = userEvent.setup()
    const router = await renderForm()
    const draft = screen.getByRole('textbox', { name: 'Text to speech' })

    await user.type(draft, 'First line')
    await user.keyboard('{Shift>}{Enter}{/Shift}')
    await user.type(draft, 'Second line')
    expect(draft).toHaveValue('First line\nSecond line')
    expect(router.state.location.pathname).toBe('/')

    await user.keyboard('{Enter}')

    await waitFor(() => {
      expect(router.state.location.href).toBe('/voice-studio?tool=single')
      expect(router.state.location.state.creatorSpeechDraft).toBe(
        'First line\nSecond line'
      )
    })
  } finally {
    scroll.mockRestore()
  }
})

test('keeps the draft visible while Enter is used to compose text', async () => {
  const user = userEvent.setup()
  const router = await renderForm()
  const draft = screen.getByRole('textbox', { name: 'Text to speech' })
  expect(
    screen.getByRole('button', { name: 'Edit in speech editor' })
  ).toBeDisabled()

  await user.type(draft, '中文文稿')
  fireEvent.keyDown(draft, { key: 'Enter', isComposing: true })

  expect(router.state.location.pathname).toBe('/')
  expect(draft).toHaveValue('中文文稿')
})

test('fills the draft from an example and keeps typing in the composer', async () => {
  const user = userEvent.setup()
  await renderForm([
    { label: 'Bedtime story', text: 'Once upon a time.' },
    { label: 'Podcast intro', text: 'Welcome back to the show.' },
  ])
  const examples = screen.getByRole('group', { name: 'Try an example' })
  const draft = screen.getByRole('textbox', { name: 'Text to speech' })

  await user.click(
    within(examples).getByRole('button', { name: 'Podcast intro' })
  )

  expect(draft).toHaveValue('Welcome back to the show.')
  expect(draft).toHaveFocus()
  expect(
    screen.getByRole('button', { name: 'Edit in speech editor' })
  ).toBeEnabled()
})
