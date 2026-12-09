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
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { expect, test, vi } from 'vitest'

import { VoicePicker, type VoicePickerGroup } from '../voice-picker'

const voices: VoicePickerGroup[] = [
  {
    label: 'My voices',
    items: [{ value: 'narrator-id', label: 'Narrator' }],
  },
  {
    label: 'Library voices',
    items: [
      {
        value: 'inactive-id',
        label: 'Unavailable voice',
        keywords: ['broadcast'],
        disabled: true,
      },
      { value: 'host-id', label: 'Warm host', keywords: ['broadcast'] },
    ],
  },
]

test('searches grouped voices with the keyboard and closes after selecting an available match', async () => {
  const user = userEvent.setup()
  const onSelect = vi.fn()
  function Picker() {
    const [value, setValue] = useState('narrator-id')
    return (
      <VoicePicker
        groups={voices}
        value={value}
        onValueChange={(next) => {
          onSelect(next)
          setValue(next)
        }}
      />
    )
  }
  render(<Picker />)

  const trigger = screen.getByRole('combobox', { name: 'Voice' })
  expect(trigger).toHaveTextContent('Narrator')
  await user.tab()
  expect(trigger).toHaveFocus()
  await user.keyboard('{Enter}')
  const search = await screen.findByRole('combobox', {
    name: 'Search voices...',
  })
  await waitFor(() => expect(search).toHaveFocus())
  expect(trigger).toHaveAttribute('aria-expanded', 'true')

  expect(
    within(screen.getByRole('group', { name: 'My voices' })).getByRole(
      'option',
      {
        name: 'Narrator',
      }
    )
  ).toBeVisible()
  await user.type(search, 'broadcast')
  expect(screen.queryByRole('option', { name: 'Narrator' })).toBeNull()
  expect(
    within(screen.getByRole('group', { name: 'Library voices' })).getByRole(
      'option',
      { name: 'Unavailable voice' }
    )
  ).toHaveAttribute('aria-disabled', 'true')
  await user.keyboard('{ArrowDown}{Enter}')

  expect(onSelect).toHaveBeenCalledExactlyOnceWith('host-id')
  expect(trigger).toHaveTextContent('Warm host')
  expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await waitFor(() => expect(trigger).toHaveFocus())
})

test('shows an empty search and dismisses it with Escape while retaining the saved label', async () => {
  const user = userEvent.setup()
  const onSelect = vi.fn()
  render(
    <VoicePicker
      groups={voices}
      value='saved-id'
      selectedLabel='Saved directory voice'
      onValueChange={onSelect}
    />
  )

  const trigger = screen.getByRole('combobox', { name: 'Voice' })
  await user.click(trigger)
  const search = await screen.findByRole('combobox', {
    name: 'Search voices...',
  })
  await user.type(search, 'no such voice')
  expect(screen.getByText('No results found.')).toBeVisible()
  await user.keyboard('{Escape}')

  expect(onSelect).not.toHaveBeenCalled()
  expect(trigger).toHaveTextContent('Saved directory voice')
  expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await waitFor(() => expect(trigger).toHaveFocus())
})

test('keeps the chooser closed when disabled', async () => {
  const user = userEvent.setup()
  render(
    <VoicePicker
      disabled
      groups={voices}
      value='narrator-id'
      onValueChange={vi.fn()}
    />
  )

  const trigger = screen.getByRole('combobox', { name: 'Voice' })
  expect(trigger).toBeDisabled()
  await user.tab()
  expect(trigger).not.toHaveFocus()
  expect(trigger).toHaveAttribute('aria-expanded', 'false')
})

test('keeps a single decorative Orb on the trigger and falls back when WebGL cannot start', async () => {
  const user = userEvent.setup()
  const matchMedia = window.matchMedia
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    ...matchMedia(query),
    matches: false,
  }))
  vi.stubGlobal('WebGL2RenderingContext', function WebGL2RenderingContext() {})
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)

  try {
    render(
      <VoicePicker
        groups={voices}
        value='narrator-id'
        onValueChange={vi.fn()}
      />
    )

    const trigger = screen.getByRole('combobox', { name: 'Voice' })
    await waitFor(() =>
      expect(trigger.querySelector('canvas')).toBeInTheDocument()
    )
    const canvas = trigger.querySelector('canvas')
    expect(canvas).toHaveClass('invisible')
    expect(trigger.querySelector('.lucide-mic')).toBeVisible()

    await user.click(trigger)
    const choices = await screen.findByRole('listbox')
    expect(choices.querySelector('canvas')).toBeNull()
    expect(document.querySelectorAll('canvas')).toHaveLength(1)
    expect(
      within(choices).getByRole('option', { name: 'Warm host' })
    ).toBeVisible()
  } finally {
    vi.unstubAllGlobals()
  }
})
