import { MeshGradient } from '@paper-design/shaders-react'

export default function OceanCanvas({
  colors,
  animated,
}: {
  colors: string[]
  animated: boolean
}) {
  if (colors.length < 2) return null

  return (
    <MeshGradient
      colors={colors}
      distortion={0.9}
      swirl={0.6}
      grainMixer={0.08}
      grainOverlay={0.16}
      speed={animated ? 0.3 : 0}
      scale={1.08}
      minPixelRatio={1.75}
      maxPixelCount={2_400_000}
      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
    />
  )
}
