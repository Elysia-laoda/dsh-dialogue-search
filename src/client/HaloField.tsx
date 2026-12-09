/**
 * HaloField —— HaloStage 的 React 外壳。
 * HALOFLUX by Ryder191 — https://github.com/Ryder191/haloflux（非商业许可）
 */

import { useEffect, useRef } from 'react'
import { HaloStage, PALETTES } from './haloStage.js'

export interface HaloFieldProps {
  theme: 'dark' | 'light'
  /** 每次递增都会让舞台打一个强拍（新结果到达等）。 */
  pulse: number
  /** 环带数据块的小标题词元。 */
  tokens: string[]
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function HaloField({ theme, pulse, tokens }: HaloFieldProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<HaloStage | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const stage = new HaloStage(canvas, { palette: PALETTES[theme], still: prefersReducedMotion() })
    stageRef.current = stage
    const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
    const onMotion = (): void => stage.setStill(prefersReducedMotion())
    media?.addEventListener?.('change', onMotion)
    return () => {
      media?.removeEventListener?.('change', onMotion)
      stage.destroy()
      stageRef.current = null
    }
    // 主题由下一个 effect 同步，避免切换主题时重建整个舞台
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => { stageRef.current?.setPalette(PALETTES[theme]) }, [theme])
  useEffect(() => { stageRef.current?.setTokens(tokens) }, [tokens])
  useEffect(() => { if (pulse > 0) stageRef.current?.kick(1) }, [pulse])

  return <div className="dgs-halo-field" aria-hidden="true"><canvas ref={canvasRef} /></div>
}
