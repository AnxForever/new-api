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

/** Largest file we will read into the editor, checked before reading. */
export const MAX_IMPORT_BYTES = 1024 * 1024
/**
 * Editing ceiling. Well above the 5,000/2,000 generation limits so a whole
 * document stays visible for review, but low enough that parsing and line
 * previews stay responsive.
 */
export const MAX_IMPORT_CHARS = 20_000
export const TEXT_IMPORT_ACCEPT = '.txt,.md,text/plain,text/markdown'

const TEXT_EXTENSIONS = ['.txt', '.md']

export type TextImportErrorCode =
  | 'unsupported_type'
  | 'too_large'
  | 'too_long'
  | 'empty'
  | 'binary'
  | 'decode_failed'
  | 'read_failed'

export class TextImportError extends Error {
  readonly code: TextImportErrorCode

  constructor(code: TextImportErrorCode) {
    super(code)
    this.name = 'TextImportError'
    this.code = code
  }
}

export function hasTextImportExtension(name: string): boolean {
  const lower = name.toLowerCase()
  return TEXT_EXTENSIONS.some((extension) => lower.endsWith(extension))
}

function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(3))
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le', { fatal: true }).decode(
      bytes.subarray(2)
    )
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be', { fatal: true }).decode(
      bytes.subarray(2)
    )
  }
  // Without a BOM, a NUL byte in ordinary text usually means a binary file.
  if (bytes.includes(0)) {
    throw new TextImportError('binary')
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

/**
 * Reads a local `.txt`/`.md` file. Nothing leaves the browser: the returned
 * text only fills the editor, and sending it stays an explicit action.
 */
export async function readTextImport(file: File): Promise<string> {
  if (!hasTextImportExtension(file.name)) {
    throw new TextImportError('unsupported_type')
  }
  if (file.size === 0) {
    throw new TextImportError('empty')
  }
  if (file.size > MAX_IMPORT_BYTES) {
    throw new TextImportError('too_large')
  }
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await file.arrayBuffer())
  } catch {
    throw new TextImportError('read_failed')
  }
  let text: string
  try {
    text = decodeText(bytes)
  } catch (error) {
    throw error instanceof TextImportError
      ? error
      : new TextImportError('decode_failed')
  }
  if (!text.trim()) {
    throw new TextImportError('empty')
  }
  if ([...text].length > MAX_IMPORT_CHARS) {
    throw new TextImportError('too_long')
  }
  return text
}

export function joinDraft(base: string, incoming: string): string {
  if (!base.trim()) return incoming
  return `${base.replace(/\s+$/, '')}\n\n${incoming.replace(/^\s+/, '')}`
}
