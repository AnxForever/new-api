import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { CreatorAudioPlayer } from '../creator-audio-player'

function renderedAudio(container: HTMLElement) {
  const audio = container.querySelector('audio')
  if (!audio) throw new Error('The player did not render an audio element')
  return audio
}

beforeEach(() => {
  const playing = new WeakSet<HTMLMediaElement>()
  vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(
    function (this: HTMLMediaElement) {
      return !playing.has(this)
    }
  )
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (
    this: HTMLMediaElement
  ) {
    playing.add(this)
    return Promise.resolve()
  })
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (
    this: HTMLMediaElement
  ) {
    playing.delete(this)
  })
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
})

describe('CreatorAudioPlayer', () => {
  it('pauses the previous audio when a playing result is replaced', async () => {
    const user = userEvent.setup()
    const { container, rerender } = render(
      <CreatorAudioPlayer src='blob:first-result' title='First take' />
    )
    const first = renderedAudio(container)
    expect(first).toHaveAttribute('src', 'blob:first-result')

    await user.click(screen.getByRole('button', { name: 'Play' }))
    expect(await screen.findByRole('button', { name: 'Pause' })).toBeEnabled()
    expect(first.paused).toBe(false)

    rerender(<CreatorAudioPlayer src='blob:next-result' title='Next take' />)

    expect(first.paused).toBe(true)
    expect(renderedAudio(container)).toHaveAttribute('src', 'blob:next-result')
    expect(screen.getByRole('group', { name: 'Next take' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled()
  })

  it('enables keyboard seeking when the audio obtains a finite duration', async () => {
    const user = userEvent.setup()
    const { container } = render(<CreatorAudioPlayer src='blob:result' />)
    const audio = renderedAudio(container)
    const slider = screen.getByRole('slider', { name: 'Progress' })
    expect(slider).toBeDisabled()
    expect(screen.getByText('--:--')).toBeVisible()

    Object.defineProperty(audio, 'duration', { value: 60 })
    await waitFor(() => expect(slider).toBeEnabled())
    slider.focus()
    await user.keyboard('{ArrowRight}')

    expect(audio.currentTime).toBeCloseTo(0.25)
    expect(screen.getByText('1:00')).toBeVisible()
  })

  it('reports a playback rejection and allows the user to retry', async () => {
    const user = userEvent.setup()
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(
      new DOMException('The media failed to play', 'NotSupportedError')
    )
    render(<CreatorAudioPlayer src='blob:result' />)

    await user.click(screen.getByRole('button', { name: 'Play' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Audio playback failed'
    )

    await user.click(screen.getByRole('button', { name: 'Play' }))
    expect(await screen.findByRole('button', { name: 'Pause' })).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
