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
import * as React from 'react'
import { useRef, useState } from 'react'

import { cn } from '@/lib/utils'

export type FilePickerState = {
  /** Opens the native file dialog. Does nothing while the picker is disabled. */
  open: () => void
  isDragActive: boolean
}

type FilePickerProps = Omit<
  React.ComponentProps<'div'>,
  'onSelect' | 'children'
> & {
  inputId: string
  accept: string
  /** Accessible name of the visually hidden native input. */
  label: string
  onSelect: (file: File) => void
  children: (state: FilePickerState) => React.ReactNode
  disabled?: boolean
  /** Extra classes applied to the drop target while a file hovers over it. */
  activeClassName?: string
}

/**
 * A container that accepts either a clicked file or a dropped one, and exposes
 * both through one `onSelect`. The visible control and layout belong to the
 * caller; this only owns the hidden input, drag state, and same-file reset.
 */
export function FilePicker({
  inputId,
  accept,
  label,
  onSelect,
  children,
  disabled = false,
  activeClassName,
  className,
  ...props
}: FilePickerProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [isDragActive, setIsDragActive] = useState(false)

  const select = (file?: File) => {
    if (!file || disabled) return
    onSelect(file)
  }

  return (
    <div
      data-slot='file-picker'
      aria-disabled={disabled || undefined}
      className={cn(className, isDragActive && activeClassName)}
      onDragOver={(event) => {
        if (disabled) return
        event.preventDefault()
        setIsDragActive(true)
      }}
      onDragLeave={() => setIsDragActive(false)}
      onDrop={(event) => {
        if (disabled) return
        event.preventDefault()
        setIsDragActive(false)
        select(event.dataTransfer.files[0])
      }}
      {...props}
    >
      {children({
        open: () => {
          if (!disabled) inputRef.current?.click()
        },
        isDragActive,
      })}
      {/* sr-only rather than hidden so the label stays reachable to a
        screen reader and to userEvent.upload in tests. */}
      <label className='sr-only' htmlFor={inputId}>
        {label}
      </label>
      <input
        ref={inputRef}
        id={inputId}
        type='file'
        accept={accept}
        className='sr-only'
        disabled={disabled}
        onChange={(event) => {
          select(event.target.files?.[0])
          // Allow re-picking the same file after an error.
          event.target.value = ''
        }}
      />
    </div>
  )
}
