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
import { useEffect, useState } from 'react'

export type VisibleViewport = {
  /** Height the on-screen keyboard has left us, in CSS pixels. */
  height: number
  /** How far the visual viewport is scrolled from the layout viewport. */
  top: number
}

/**
 * A `100dvh` panel runs under the on-screen keyboard: the keyboard is a visual
 * viewport change, not a layout one, so on phones the composer ends up hidden
 * behind it (or behind the iOS toolbar). Tracking `visualViewport` lets a
 * full-screen sheet size itself to the part of the screen the user can
 * actually see, and pick up the height again as soon as the keyboard closes.
 */
export function useVisibleViewport(): VisibleViewport | null {
  // Read the box on the first render too: waiting for the effect would paint
  // one frame at full height and then snap, which is exactly the jump this
  // hook exists to avoid.
  const [box, setBox] = useState<VisibleViewport | null>(() => {
    const viewport = typeof window === 'undefined' ? null : window.visualViewport
    return viewport ? { height: viewport.height, top: viewport.offsetTop } : null
  })

  useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    let frame = 0
    const update = () => {
      frame = 0
      setBox({ height: viewport.height, top: viewport.offsetTop })
    }
    // Resize fires rapidly while the keyboard animates; coalesce to one frame.
    const schedule = () => {
      if (frame) return
      frame = window.requestAnimationFrame(update)
    }
    update()
    viewport.addEventListener('resize', schedule)
    viewport.addEventListener('scroll', schedule)
    return () => {
      if (frame) window.cancelAnimationFrame(frame)
      viewport.removeEventListener('resize', schedule)
      viewport.removeEventListener('scroll', schedule)
    }
  }, [])

  return box
}