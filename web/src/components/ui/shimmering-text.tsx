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
// ShimmeringText from ElevenLabs UI (https://ui.elevenlabs.io, MIT).
import { motion } from 'motion/react'
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'

import { cn } from '@/lib/utils'

export interface ShimmeringTextProps {
  text: string
  duration?: number
  delay?: number
  repeat?: boolean
  repeatDelay?: number
  className?: string
  startOnView?: boolean
  once?: boolean
  inViewMargin?: string
  spread?: number
  color?: string
  shimmerColor?: string
}

export function ShimmeringText(props: ShimmeringTextProps) {
  const duration = props.duration ?? 2
  const delay = props.delay ?? 0
  const repeat = props.repeat ?? true
  const repeatDelay = props.repeatDelay ?? 0.5
  const startOnView = props.startOnView ?? true
  const once = props.once ?? false
  const spread = props.spread ?? 2

  const ref = useRef<HTMLSpanElement>(null)
  const [inView, setInView] = useState(
    () => !startOnView || typeof IntersectionObserver === 'undefined'
  )

  useEffect(() => {
    if (!startOnView || typeof IntersectionObserver === 'undefined') {
      setInView(true)
      return
    }
    const element = ref.current
    if (!element) return
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (!entry) return
        if (entry.isIntersecting) {
          setInView(true)
          if (once) observer.disconnect()
        } else if (!once) {
          setInView(false)
        }
      },
      props.inViewMargin ? { rootMargin: props.inViewMargin } : undefined
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [startOnView, once, props.inViewMargin])

  const dynamicSpread = useMemo(
    () => props.text.length * spread,
    [props.text, spread]
  )
  const shouldAnimate = !startOnView || inView

  return (
    <motion.span
      ref={ref}
      className={cn(
        'relative inline-block bg-[length:250%_100%,auto] bg-clip-text text-transparent',
        '[--base-color:var(--muted-foreground)] [--shimmer-color:var(--foreground)]',
        '[background-repeat:no-repeat,padding-box]',
        '[--shimmer-bg:linear-gradient(90deg,transparent_calc(50%-var(--spread)),var(--shimmer-color),transparent_calc(50%+var(--spread)))]',
        props.className
      )}
      style={
        {
          '--spread': `${dynamicSpread}px`,
          ...(props.color ? { '--base-color': props.color } : {}),
          ...(props.shimmerColor
            ? { '--shimmer-color': props.shimmerColor }
            : {}),
          backgroundImage:
            'var(--shimmer-bg), linear-gradient(var(--base-color), var(--base-color))',
        } as CSSProperties
      }
      initial={{
        backgroundPosition: '100% center',
        opacity: 0,
      }}
      animate={
        shouldAnimate
          ? {
              backgroundPosition: '0% center',
              opacity: 1,
            }
          : {}
      }
      transition={{
        backgroundPosition: {
          repeat: repeat ? Number.POSITIVE_INFINITY : 0,
          duration,
          delay,
          repeatDelay,
          ease: 'linear',
        },
        opacity: {
          duration: 0.3,
          delay,
        },
      }}
    >
      {props.text}
    </motion.span>
  )
}
