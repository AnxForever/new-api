import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'

import {
  ScrubBarContainer,
  ScrubBarProgress,
  ScrubBarThumb,
  ScrubBarTimeLabel,
  ScrubBarTrack,
} from '../scrub-bar'

function Player(props: {
  duration: number
  onScrubStart?: () => void
  onScrubEnd?: () => void
}) {
  const [time, setTime] = useState(3)

  return (
    <ScrubBarContainer
      value={time}
      duration={props.duration}
      onScrub={setTime}
      onScrubStart={props.onScrubStart}
      onScrubEnd={props.onScrubEnd}
    >
      <ScrubBarTrack aria-label='Playback position'>
        <ScrubBarProgress />
        <ScrubBarThumb />
      </ScrubBarTrack>
      <ScrubBarTimeLabel time={time} />
    </ScrubBarContainer>
  )
}

it('exposes a tab stop and moves playback with arrow keys, End, and Home', async () => {
  const user = userEvent.setup()
  render(<Player duration={65} />)
  const track = screen.getByRole('slider', { name: 'Playback position' })

  await user.tab()
  expect(track).toHaveFocus()
  await user.keyboard('{ArrowRight}')
  expect(track).toHaveAttribute('aria-valuenow', '8')
  expect(screen.getByText('0:08')).toBeVisible()
  await user.keyboard('{End}')
  expect(track).toHaveAttribute('aria-valuetext', '1:05')
  await user.keyboard('{Home}')
  expect(track).toHaveAttribute('aria-valuenow', '0')
})

it('keeps playback unavailable until a finite duration is known', async () => {
  const user = userEvent.setup()
  const { rerender } = render(<Player duration={Infinity} />)
  const track = screen.getByRole('slider', { name: 'Playback position' })

  expect(track).toHaveAttribute('aria-disabled', 'true')
  expect(track).toHaveAttribute('aria-valuenow', '0')
  await user.tab()
  expect(track).not.toHaveFocus()

  rerender(<Player duration={60} />)
  expect(track).toHaveAttribute('aria-disabled', 'false')
  await user.tab()
  expect(track).toHaveFocus()
})

it('clamps a drag to the track and ends scrubbing when the pointer is cancelled', () => {
  const start = vi.fn()
  const finish = vi.fn()
  render(<Player duration={60} onScrubStart={start} onScrubEnd={finish} />)
  const track = screen.getByRole('slider', { name: 'Playback position' })
  vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(100, 0, 200, 8)
  )

  fireEvent.pointerDown(track, { pointerId: 1, button: 0, clientX: 200 })
  expect(track).toHaveAttribute('aria-valuenow', '30')
  fireEvent.pointerMove(track, { pointerId: 1, clientX: 500 })
  expect(track).toHaveAttribute('aria-valuenow', '60')
  fireEvent.pointerCancel(track, { pointerId: 1 })
  expect(start).toHaveBeenCalledOnce()
  expect(finish).toHaveBeenCalledOnce()

  fireEvent.pointerMove(track, { pointerId: 1, clientX: 120 })
  expect(track).toHaveAttribute('aria-valuenow', '60')
})
