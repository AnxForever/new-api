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
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'

import { ScriptEditor } from '../script-editor'
import {
  joinDraft,
  MAX_IMPORT_BYTES,
  readTextImport,
  TextImportError,
} from '../text-import'

function Harness({
  initial = '',
  maxCount = 5000,
  onSubmit,
}: {
  initial?: string
  maxCount?: number
  onSubmit?: () => void
}) {
  const [value, setValue] = useState(initial)
  return (
    <ScriptEditor
      inputId='test-script'
      value={value}
      onChange={setValue}
      ariaLabel='Script'
      placeholder='Write here'
      count={[...value].length}
      maxCount={maxCount}
      overLimitMessage='Too long'
      onSubmitShortcut={onSubmit}
    />
  )
}

function textFile(text: string, name = 'script.txt') {
  return new File([text], name, { type: 'text/plain' })
}

function utf16File(text: string, name = 'script.txt') {
  const bytes = new Uint8Array(2 + text.length * 2)
  bytes[0] = 0xff
  bytes[1] = 0xfe
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    bytes[2 + index * 2] = code & 0xff
    bytes[3 + index * 2] = code >> 8
  }
  return new File([bytes], name, { type: 'text/plain' })
}

const editor = () => screen.getByRole('textbox', { name: 'Script' })
const fileInput = () => screen.getByLabelText('Text file')
const dropZone = () => {
  const element = document.querySelector('[data-slot=file-picker]')
  if (!element) throw new Error('file picker is missing')
  return element
}

describe('readTextImport', () => {
  it('reads UTF-8 and UTF-16 text files with a BOM', async () => {
    expect(await readTextImport(textFile('你好，世界'))).toBe('你好，世界')
    expect(await readTextImport(utf16File('你好，世界'))).toBe('你好，世界')
  })

  it('rejects unsupported extensions, empty and binary files', async () => {
    await expect(
      readTextImport(textFile('x', 'script.pdf'))
    ).rejects.toMatchObject({ code: 'unsupported_type' })
    await expect(readTextImport(textFile('   '))).rejects.toMatchObject({
      code: 'empty',
    })
    const binary = new File([new Uint8Array([0x41, 0x00, 0x42])], 'a.txt')
    await expect(readTextImport(binary)).rejects.toMatchObject({
      code: 'binary',
    })
  })

  it('rejects files over the byte limit before reading them', async () => {
    const oversized = textFile('x')
    Object.defineProperty(oversized, 'size', { value: MAX_IMPORT_BYTES + 1 })
    await expect(readTextImport(oversized)).rejects.toBeInstanceOf(
      TextImportError
    )
    await expect(readTextImport(oversized)).rejects.toMatchObject({
      code: 'too_large',
    })
  })

  it('joins an appended file with a blank line and keeps role prefixes', () => {
    expect(joinDraft('Alice: hi', 'Bob: yo')).toBe('Alice: hi\n\nBob: yo')
    expect(joinDraft('', 'Bob: yo')).toBe('Bob: yo')
  })
})

describe('ScriptEditor import', () => {
  it('grows with the text up to a scroll cap', () => {
    render(<Harness />)
    expect(editor()).toHaveClass(
      'max-h-[30dvh]',
      'sm:max-h-[40dvh]',
      'min-h-24',
      'resize-none',
      'overflow-y-auto'
    )
  })

  it('fills an empty editor straight from a chosen file', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.upload(fileInput(), textFile('Alice: hi'))
    await waitFor(() => expect(editor()).toHaveValue('Alice: hi'))
  })

  it('imports a dropped file', async () => {
    render(<Harness />)
    fireEvent.drop(dropZone(), {
      dataTransfer: { files: [textFile('Dropped text')] },
    })
    await waitFor(() => expect(editor()).toHaveValue('Dropped text'))
  })

  it('asks before adding to or replacing an existing draft', async () => {
    const user = userEvent.setup()
    render(<Harness initial='Draft' />)
    await user.upload(fileInput(), textFile('File text'))
    await screen.findByText('Import script.txt')
    await user.click(screen.getByRole('button', { name: 'Add to the end' }))
    expect(editor()).toHaveValue('Draft\n\nFile text')
  })

  it('replaces the draft only after the replace action', async () => {
    const user = userEvent.setup()
    render(<Harness initial='Draft' />)
    await user.upload(fileInput(), textFile('File text'))
    await screen.findByText('Import script.txt')
    await user.click(screen.getByRole('button', { name: 'Replace' }))
    expect(editor()).toHaveValue('File text')
  })

  it('keeps the draft when the import dialog is cancelled', async () => {
    const user = userEvent.setup()
    render(<Harness initial='Draft' />)
    await user.upload(fileInput(), textFile('File text'))
    await screen.findByText('Import script.txt')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(editor()).toHaveValue('Draft')
  })

  it('leaves the draft alone when the file is rejected', async () => {
    const user = userEvent.setup()
    render(<Harness initial='Draft' />)
    await user.upload(fileInput(), textFile('File text', 'script.pdf'))
    await waitFor(() => expect(editor()).toHaveValue('Draft'))
    expect(screen.queryByText('Import script.pdf')).not.toBeInTheDocument()
  })

  it('re-selects the same file after a rejected attempt', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const file = textFile('Second try')
    await user.upload(fileInput(), file)
    await waitFor(() => expect(editor()).toHaveValue('Second try'))
    await user.clear(editor())
    await user.upload(fileInput(), file)
    await waitFor(() => expect(editor()).toHaveValue('Second try'))
  })

  it('applies only the latest import when reads finish out of order', async () => {
    const user = userEvent.setup()
    let resolveFirst!: (value: ArrayBuffer) => void
    let resolveSecond!: (value: ArrayBuffer) => void
    const first = textFile('')
    const second = textFile('')
    Object.defineProperty(first, 'size', { value: 4 })
    Object.defineProperty(second, 'size', { value: 5 })
    first.arrayBuffer = () =>
      new Promise<ArrayBuffer>((resolve) => {
        resolveFirst = resolve
      })
    second.arrayBuffer = () =>
      new Promise<ArrayBuffer>((resolve) => {
        resolveSecond = resolve
      })
    render(<Harness />)
    await user.upload(fileInput(), first)
    await user.upload(fileInput(), second)
    resolveSecond(new TextEncoder().encode('Latest').buffer)
    await waitFor(() => expect(editor()).toHaveValue('Latest'))
    resolveFirst(new TextEncoder().encode('Stale').buffer)
    await Promise.resolve()
    expect(editor()).toHaveValue('Latest')
  })

  it('keeps newlines typed into the editor', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.type(editor(), 'one{Enter}two')
    expect(editor()).toHaveValue('one\ntwo')
  })

  it('submits only on Ctrl+Enter, never on a plain Enter', async () => {
    const user = userEvent.setup()
    let submits = 0
    render(<Harness onSubmit={() => (submits += 1)} />)
    await user.type(editor(), 'one')
    await user.keyboard('{Enter}')
    expect(editor()).toHaveValue('one\n')
    expect(submits).toBe(0)
    await user.keyboard('{Control>}{Enter}{/Control}')
    expect(submits).toBe(1)
  })

  it('warns instead of truncating when the draft exceeds the limit', () => {
    render(<Harness initial='123456' maxCount={5} />)
    expect(editor()).toHaveValue('123456')
    expect(screen.getByText('Too long')).toBeVisible()
  })
})
