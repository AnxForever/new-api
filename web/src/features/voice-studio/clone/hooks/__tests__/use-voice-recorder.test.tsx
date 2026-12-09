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
import { afterEach, expect, test, vi } from 'vitest'

import { useVoiceRecorder } from '../use-voice-recorder'

const originalMediaDevices = Object.getOwnPropertyDescriptor(
  navigator,
  'mediaDevices'
)

afterEach(() => {
  vi.unstubAllGlobals()
  if (originalMediaDevices) {
    Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices)
  } else {
    Reflect.deleteProperty(navigator, 'mediaDevices')
  }
})

test('releases a microphone that resolves after the recorder unmounts', async () => {
  const stopTrack = vi.fn()
  const microphone = {
    getTracks: () => [{ stop: stopTrack }],
  } as unknown as MediaStream
  let resolveMicrophone: (stream: MediaStream) => void = () => undefined
  const getUserMedia = vi.fn(
    () =>
      new Promise<MediaStream>((resolve) => {
        resolveMicrophone = resolve
      })
  )
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia },
  })

  const createRecorder = vi.fn()
  class FakeMediaRecorder {
    static isTypeSupported() {
      return true
    }

    state = 'inactive'
    mimeType = 'audio/webm'
    ondataavailable: ((event: { data: Blob }) => void) | null = null
    onstop: (() => void) | null = null

    constructor() {
      createRecorder()
    }

    addEventListener() {}

    start() {
      this.state = 'recording'
    }

    stop() {
      this.state = 'inactive'
      this.onstop?.()
    }
  }
  vi.stubGlobal(
    'MediaRecorder',
    FakeMediaRecorder as unknown as typeof MediaRecorder
  )

  const onComplete = vi.fn()
  const { result, unmount } = renderHook(() => useVoiceRecorder({ onComplete }))

  act(() => {
    void result.current.start()
  })
  unmount()

  await act(async () => {
    resolveMicrophone(microphone)
    await Promise.resolve()
  })

  expect(stopTrack).toHaveBeenCalledTimes(1)
  expect(createRecorder).not.toHaveBeenCalled()
  expect(onComplete).not.toHaveBeenCalled()
})
