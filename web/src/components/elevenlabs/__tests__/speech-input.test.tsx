/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.
*/
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'

import {
  SpeechInput,
  SpeechInputCancelButton,
  SpeechInputPreview,
  SpeechInputRecordButton,
} from '../speech-input'

test('keyboard controls submit recorder actions through the workbench controller', async () => {
  const user = userEvent.setup()
  const start = vi.fn()
  const stop = vi.fn()
  const cancel = vi.fn()
  function input(phase: 'idle' | 'connecting' | 'listening') {
    return (
      <SpeechInput
        controller={{
          isConnected: phase === 'listening',
          isConnecting: phase === 'connecting',
          transcript: phase === 'listening' ? 'A transcript in progress' : '',
          start,
          stop,
          cancel,
        }}
      >
        <SpeechInputRecordButton />
        <SpeechInputPreview />
        <SpeechInputCancelButton />
      </SpeechInput>
    )
  }

  const result = render(input('idle'))
  expect(
    screen.queryByRole('button', { name: 'Cancel' })
  ).not.toBeInTheDocument()
  await user.tab()
  expect(
    screen.getByRole('button', { name: 'Record in the browser' })
  ).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(start).toHaveBeenCalledOnce()

  result.rerender(input('connecting'))
  expect(screen.getByRole('button', { name: 'Loading…' })).toBeDisabled()

  result.rerender(input('listening'))
  expect(screen.getByText('A transcript in progress')).toBeInTheDocument()
  screen.getByRole('button', { name: 'Stop recording' }).focus()
  await user.keyboard('{Enter}')
  expect(stop).toHaveBeenCalledOnce()
  await user.tab()
  expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(cancel).toHaveBeenCalledOnce()
})
