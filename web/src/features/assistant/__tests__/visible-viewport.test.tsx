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
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { useVisibleViewport } from '../lib/visible-viewport'

const originalVisualViewport = Object.getOwnPropertyDescriptor(
  window,
  'visualViewport'
)

/**
 * jsdom has no `visualViewport`, so the hook reads a stand-in that we can
 * resize the way an on-screen keyboard does.
 */
function installVisualViewport(height: number, offsetTop = 0) {
  const target = new EventTarget()
  const viewport = { height, offsetTop, addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target) }
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: viewport,
  })
  return {
    viewport,
    set(nextHeight: number, nextOffsetTop = offsetTop) {
      viewport.height = nextHeight
      viewport.offsetTop = nextOffsetTop
      target.dispatchEvent(new Event('resize'))
    },
  }
}

afterEach(() => {
  if (originalVisualViewport) {
    Object.defineProperty(window, 'visualViewport', originalVisualViewport)
  } else {
    Reflect.deleteProperty(window, 'visualViewport')
  }
})

describe('useVisibleViewport', () => {
  it('reports no box when the browser has no visual viewport', () => {
    Reflect.deleteProperty(window, 'visualViewport')
    const { result } = renderHook(() => useVisibleViewport())
    expect(result.current).toBeNull()
  })

  it('starts from the current box and follows the keyboard opening and closing', async () => {
    const fake = installVisualViewport(700)
    const { result } = renderHook(() => useVisibleViewport())
    await act(async () => {})
    expect(result.current).toEqual({ height: 700, top: 0 })

    await act(async () => {
      fake.set(420)
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    })
    expect(result.current).toEqual({ height: 420, top: 0 })

    await act(async () => {
      fake.set(700)
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    })
    expect(result.current).toEqual({ height: 700, top: 0 })
  })

  it('carries the offset of a viewport pushed up by the page', async () => {
    const fake = installVisualViewport(500, 60)
    const { result } = renderHook(() => useVisibleViewport())
    await act(async () => {})
    expect(result.current).toEqual({ height: 500, top: 60 })

    await act(async () => {
      fake.set(500, 0)
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    })
    expect(result.current).toEqual({ height: 500, top: 0 })
  })
})