import { useId } from 'react'
import type { PowerState } from '../../lib/powerStates'
import { usePalette } from './context'

interface DiskIconProps {
  state: PowerState
  size?: number
}

export function DiskIcon({ state, size = 16 }: DiskIconProps) {
  const palette = usePalette()
  const uid = useId().replace(/[:]/g, '')

  const animate = state === 'awake' || state === 'lowpower'
  const shimDur = state === 'awake' ? '2s' : '6s'
  const color = state === 'nodata' ? palette.nodata.color : palette.awake.color

  return (
    <svg width={size} height={size} viewBox="0 0 24 24" style={{ flexShrink: 0 }}>
      <defs>
        <radialGradient id={`pg-${uid}`} cx="40%" cy="40%" r="55%">
          <stop offset="0%" stopColor={color} stopOpacity="0.2" />
          <stop offset="100%" stopColor={color} stopOpacity="0.03" />
        </radialGradient>
        <clipPath id={`clip-${uid}`}>
          <circle cx="12" cy="12" r="10.2" />
        </clipPath>
      </defs>
      <circle
        cx="12"
        cy="12"
        r="10.5"
        fill="none"
        stroke={color}
        strokeWidth="1.3"
        opacity="0.45"
      />
      <circle cx="12" cy="12" r="10.2" fill={`url(#pg-${uid})`} />
      <circle cx="12" cy="12" r="8.5" fill="none" stroke={color} strokeWidth="0.3" opacity="0.15" />
      <circle cx="12" cy="12" r="6.5" fill="none" stroke={color} strokeWidth="0.3" opacity="0.12" />
      <circle cx="12" cy="12" r="4.5" fill="none" stroke={color} strokeWidth="0.3" opacity="0.1" />
      <g clipPath={`url(#clip-${uid})`}>
        <path
          d="M2 8 Q12 6 22 14"
          fill="none"
          stroke={color}
          strokeWidth="1.1"
          strokeLinecap="round"
          opacity={animate ? 0.55 : 0.15}
        >
          {animate && (
            <>
              <animate
                attributeName="opacity"
                values="0.55;0.15;0.55"
                dur={shimDur}
                repeatCount="indefinite"
              />
              <animate
                attributeName="d"
                values="M2 8 Q12 6 22 14;M2 12 Q12 8 22 10;M2 8 Q12 6 22 14"
                dur={shimDur}
                repeatCount="indefinite"
              />
            </>
          )}
        </path>
        <path
          d="M4 10 Q12 9 20 16"
          fill="none"
          stroke={color}
          strokeWidth="0.6"
          strokeLinecap="round"
          opacity={animate ? 0.35 : 0.08}
        >
          {animate && (
            <>
              <animate
                attributeName="opacity"
                values="0.35;0.1;0.35"
                dur={shimDur}
                repeatCount="indefinite"
                begin="0.4s"
              />
              <animate
                attributeName="d"
                values="M4 10 Q12 9 20 16;M4 14 Q12 11 20 12;M4 10 Q12 9 20 16"
                dur={shimDur}
                repeatCount="indefinite"
                begin="0.4s"
              />
            </>
          )}
        </path>
      </g>
      <circle
        cx="12"
        cy="12"
        r="2.8"
        fill="none"
        stroke={color}
        strokeWidth="0.8"
        opacity={animate ? 0.5 : 0.25}
      />
      <circle cx="12" cy="12" r="1.6" fill={color} opacity={animate ? 0.8 : 0.3} />
      <circle cx="12" cy="12" r="0.6" fill={color} opacity={animate ? 1 : 0.5} />
    </svg>
  )
}
