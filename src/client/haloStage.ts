/**
 * haloStage.ts —— 面板顶部 HUD 舞台的 Canvas 引擎（不依赖 React）。
 *
 * 视觉系统重新实现自 HALOFLUX by Ryder191 —— https://github.com/Ryder191/haloflux
 * （仅限非商业用途，见 HALOFLUX-LICENSE.md）：
 *  - 圆心落在舞台左外侧的巨型环带，环内是一格格预渲染的微型数据块；
 *  - 环内织网 + 沿弦线跑动的亮线 + 节拍触发的成组光束；
 *  - 环外放射光束（远 / 主 / 近三层）、宽光带、向外飞出的流线；
 *  - 一切由不均匀的节拍时钟驱动：环带停顿—急转，光束随拍伸缩。
 *
 * 与原作不同的地方：没有自动运镜（舞台上叠着搜索控件），节拍可被搜索结果
 * 主动「踢」一下（kick），微型数据块的文字取自真实索引词元。
 */

type RGB = readonly [number, number, number]

export interface StagePalette {
  bg: string
  band: string
  ink: RGB
  dim: RGB
  pink: RGB
  teal: RGB
  violet: RGB
  olive: RGB
  /** 暗底用 lighter 叠加发光；亮底改用正常叠加，否则光束会被冲白。 */
  additive: boolean
}

export const PALETTES: Record<'dark' | 'light', StagePalette> = {
  dark: {
    bg: '#08090b', band: '#040506',
    ink: [232, 235, 242], dim: [150, 156, 168],
    pink: [240, 166, 198], teal: [152, 224, 207], violet: [196, 184, 246], olive: [206, 212, 150],
    additive: true,
  },
  light: {
    bg: '#eceae4', band: '#f6f5f1',
    ink: [22, 24, 29], dim: [96, 100, 110],
    pink: [184, 58, 112], teal: [18, 116, 100], violet: [96, 72, 172], olive: [104, 110, 34],
    additive: false,
  },
}

const TAU = Math.PI * 2
const FONT = '"JetBrains Mono","Cascadia Mono",Consolas,ui-monospace,monospace'
const rnd = Math.random
const rr = (a: number, b: number): number => a + rnd() * (b - a)
const pick = <T,>(list: readonly T[]): T => list[(rnd() * list.length) | 0]
const clamp = (v: number, a: number, b: number): number => Math.max(a, Math.min(b, v))
const gauss = (): number => (rnd() + rnd() + rnd() - 1.5) / 1.5
const easeIO = (t: number): number => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
const easeOX = (t: number): number => { const c = 1.6; return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2) }
const rgba = (t: RGB, a: number): string => `rgba(${t[0]},${t[1]},${t[2]},${clamp(a, 0, 1).toFixed(3)})`
const hash = (n: number): number => { const s = Math.sin(n * 127.1) * 43758.5453; return s - Math.floor(s) }

/** 不均匀节拍型（单位：拍）。 */
const PATTERN = [0.5, 0.25, 0.25, 0.5, 0.5, 0.75, 0.25, 0.25, 0.25, 1.0]
const TEMPO = 1.35

const BASE_HEAD = ['USER', 'AI / TEXT', 'THOUGHT', 'FTS5', 'TRIGRAM', 'BM25', 'SEQ', 'TURN', 'CLEAN', 'INDEX', 'QUERY',
  'SNIPPET', 'SESSION', 'CONTEXT', 'DEDUP', 'BRANCH', 'TIMELINE', 'PREVIEW', 'SKIP:TOOL', 'SKIP:INJECT']
const KEYS = ['seq', 'turn', 'bm25', 'hits', 'user', 'ai', 'think', 'tok', 'sess', 'msg', 'idx', 'lag', 'rank', 'ctx']
const CODE_T = ['match()', 'fts5', 'trigram', 'bm25(q)', 'LIKE', 'user', 'assistant', 'reasoning', 'seq++', 'turn', 'snippet',
  'rank', 'hit', 'emit', 'skip', 'tool:0', 'inject:0', 'ok', 'PASS', '->', '==', 'clean', 'fold()', 'dedup', 'open()']

interface Slot { a: number; da: number; hpx: number; c: HTMLCanvasElement | null; flash: number }
interface Runner { x0: number; y0: number; x1: number; y1: number; t: number; sp: number; len: number; tint: number; mode: number }
interface Comet { x0: number; y0: number; x1: number; y1: number; nx: number; ny: number; lines: number; gap: number; t: number; dur: number; tint: number; w: number }
interface Strand { a: number; base: number; ph: number; sp: number; tint: number; layer: number }
interface Flyer { a: number; r: number; sp: number; len: number; life: number; tint: number; burst: boolean }
interface Haze { a: number; w: number; len: number; life: number; age: number }

export interface HaloStageOptions {
  palette?: StagePalette
  /** 只渲染一帧（减少动态效果）。 */
  still?: boolean
}

export class HaloStage {
  private readonly canvas: HTMLCanvasElement
  private ctx: CanvasRenderingContext2D
  private palette: StagePalette
  private still: boolean
  private dpr = 1
  private W = 0
  private H = 0
  private cx = 0
  private cy = 0
  private R = 0
  private RO = 0
  private RMAX = 0
  private thV = 0.5
  private thS = 0.5
  private slotScale = 2

  private web: HTMLCanvasElement | null = null
  private webPulse: HTMLCanvasElement | null = null
  private glow: HTMLCanvasElement | null = null
  private slots: Slot[] = []
  private runners: Runner[] = []
  private comets: Comet[] = []
  private strands: Strand[] = []
  private flyers: Flyer[] = []
  private hazes: Haze[] = []
  private heads: string[] = BASE_HEAD

  private ringRot = 0
  private rot = { from: 0, to: 0, t: 1, dur: 1, ease: easeIO }
  private webRot = 0
  private beatT = 0.4
  private beatI = 0
  private beatN = 0
  private sinceBeat = 9
  private env = 0
  private layerEnv = [0.8, 0.8, 0.8]
  private surge = 0

  private raf = 0
  private last = 0
  private running = false
  private visible = true
  private readonly observer: ResizeObserver
  private readonly intersection: IntersectionObserver | null
  private readonly onVisibility: () => void

  constructor(canvas: HTMLCanvasElement, options: HaloStageOptions = {}) {
    this.canvas = canvas
    this.ctx = canvas.getContext('2d')!
    this.palette = options.palette ?? PALETTES.dark
    this.still = options.still ?? false
    this.observer = new ResizeObserver(() => this.resize())
    this.observer.observe(canvas)
    this.intersection = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
        this.visible = entries.some((entry) => entry.isIntersecting)
        this.schedule()
      })
      : null
    this.intersection?.observe(canvas)
    this.onVisibility = () => this.schedule()
    document.addEventListener('visibilitychange', this.onVisibility)
    this.resize()
  }

  destroy(): void {
    this.running = false
    cancelAnimationFrame(this.raf)
    this.observer.disconnect()
    this.intersection?.disconnect()
    document.removeEventListener('visibilitychange', this.onVisibility)
  }

  setPalette(palette: StagePalette): void {
    if (palette === this.palette) return
    this.palette = palette
    this.rebuild()
  }

  setStill(still: boolean): void {
    if (still === this.still) return
    this.still = still
    this.schedule()
    if (still) this.paintStill()
  }

  /** 环带数据块的小标题词元（来自真实索引：工作区名、查询词…）。 */
  setTokens(tokens: string[]): void {
    const clean = tokens.map((token) => token.trim().toUpperCase().slice(0, 18)).filter(Boolean)
    this.heads = clean.length ? [...clean, ...clean, ...BASE_HEAD] : BASE_HEAD
  }

  /** 搜索结果到达等事件：强拍 + 光束爆发 + 数据块闪烁。 */
  kick(strength = 1): void {
    this.surge = Math.max(this.surge, clamp(strength, 0, 1.5))
    this.onBeat(true)
    const n = Math.round(6 + 6 * strength)
    for (let i = 0; i < n; i++) this.spawnComet(true)
    for (let i = 0; i < 3; i++) this.spawnFlyBurst()
    for (let i = 0; i < 5; i++) this.flashSlotAt(rr(-this.thV, this.thV))
    if (this.still) this.paintStill()
  }

  // ---------------------------------------------------------------- layout

  private resize(): void {
    const rect = this.canvas.getBoundingClientRect()
    const w = Math.round(rect.width)
    const h = Math.round(rect.height)
    if (w < 2 || h < 2) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    if (w === this.W && h === this.H && dpr === this.dpr) return
    this.W = w
    this.H = h
    this.dpr = dpr
    this.canvas.width = Math.round(w * dpr)
    this.canvas.height = Math.round(h * dpr)
    this.ctx = this.canvas.getContext('2d')!
    this.rebuild()
  }

  private rebuild(): void {
    const { W, H } = this
    if (!W || !H) return
    // 圆心在舞台左外侧；半径控制成「在可见高度里能看出弧线」的尺度，
    // 太小会变成 C 形，太大就退化成一条竖线。
    const narrow = W < 620
    this.cx = narrow ? W * 0.62 - Math.max(H * 1.5, W * 0.5) : W * 0.02
    this.cy = H * 0.5
    this.R = narrow ? Math.max(H * 1.5, W * 0.5) : Math.max(H * 1.35, W * 0.3)
    this.RO = this.R + clamp(W * 0.075, 58, 108)
    this.RMAX = Math.hypot(W - this.cx, H / 2) + 40
    this.thV = Math.asin(Math.min(1, (H / 2 + 60) / this.R))
    this.thS = Math.asin(Math.min(1, (H / 2 + 30) / this.RO))
    this.slotScale = Math.min(3, this.dpr * 1.6)
    this.buildWeb()
    this.buildSlots()
    this.buildStrands()
    this.runners = Array.from({ length: 46 }, () => this.newRunner())
    this.comets = []
    this.flyers = Array.from({ length: 90 }, () => this.newFlyer(true))
    this.hazes = Array.from({ length: 7 }, () => this.newHaze(true))
    const gw = Math.max(1, Math.ceil(W / 3))
    const gh = Math.max(1, Math.ceil(H / 3))
    if (!this.glow) this.glow = document.createElement('canvas')
    this.glow.width = gw
    this.glow.height = gh
    this.schedule()
    if (this.still) this.paintStill()
  }

  private buildWeb(): void {
    const { R, palette: p, dpr } = this
    const size = Math.ceil(R * 2)
    const make = (bright: boolean): HTMLCanvasElement => {
      const c = document.createElement('canvas')
      c.width = Math.ceil(size * dpr)
      c.height = Math.ceil(size * dpr)
      const x = c.getContext('2d')!
      x.setTransform(dpr, 0, 0, dpr, 0, 0)
      x.translate(R, R)
      const n = bright ? 140 : 900
      x.lineWidth = bright ? 0.6 : 0.45
      for (let i = 0; i < n; i++) {
        // 偏向环内右侧（可见区）分布的弦线
        const a0 = rr(-1.3, 1.3) + (rnd() < 0.3 ? Math.PI : 0)
        const a1 = a0 + rr(0.4, 2.6) * (rnd() < 0.5 ? 1 : -1)
        const r0 = R * Math.sqrt(rr(0.05, 0.98))
        const r1 = R * Math.sqrt(rr(0.05, 0.98))
        const tint = rnd() < 0.08 ? p.pink : rnd() < 0.06 ? p.violet : p.ink
        x.strokeStyle = rgba(tint, bright ? rr(0.18, 0.55) : rr(0.025, 0.11))
        x.beginPath()
        x.moveTo(Math.cos(a0) * r0, Math.sin(a0) * r0)
        x.lineTo(Math.cos(a1) * r1, Math.sin(a1) * r1)
        x.stroke()
      }
      if (!bright) {
        for (let i = 0; i < 46; i++) {
          const a = rr(-1.4, 1.4)
          const r = R * Math.sqrt(rnd()) * 0.96
          x.strokeStyle = rgba(p.ink, rr(0.08, 0.28))
          x.beginPath()
          x.arc(Math.cos(a) * r, Math.sin(a) * r, rr(1.2, 4), 0, TAU)
          x.stroke()
        }
        // 零星的小刻度串（原作环内的“数据颗粒”）
        x.fillStyle = rgba(p.ink, 0.5)
        for (let i = 0; i < 6; i++) {
          const a = rr(-0.9, 0.9)
          const r = R * rr(0.4, 0.85)
          const bx = Math.cos(a) * r
          const by = Math.sin(a) * r
          for (let k = 0; k < 14; k++) x.fillRect(bx + k * 2.2, by + rr(-2, 2), 1, rr(2, 5))
        }
      }
      return c
    }
    this.web = make(false)
    this.webPulse = make(true)
  }

  private buildSlots(): void {
    const band = this.RO - this.R
    const mid = this.R + band * 0.42
    this.slots = []
    let a = 0
    while (a < TAU - 0.03) {
      const hpx = rr(16, 64)
      const da = hpx / mid
      const gap = rr(3, 8) / mid
      this.slots.push({ a: a + da / 2, da, hpx, c: null, flash: 0 })
      a += da + gap
    }
  }

  private buildStrands(): void {
    const strands: Strand[] = []
    const profile = (a: number): number => {
      // 赤道附近最长，两侧衰减，叠一点噪声让轮廓参差
      const k = 1 - Math.pow(Math.abs(a) / (this.thS + 0.05), 1.6)
      return clamp(k, 0.05, 1) * (0.55 + 0.45 * hash(Math.round(a * 400)))
    }
    const layers: Array<[number, number]> = [[0.5, 0], [0.26, 1], [1.1, 2]]
    for (const [stepDeg, layer] of layers) {
      const step = stepDeg * Math.PI / 180
      for (let a = -this.thS; a <= this.thS; a += step * rr(0.6, 1.4)) {
        if (layer === 2 && rnd() < 0.55) continue
        const tintRoll = rnd()
        strands.push({
          a, layer,
          base: profile(a) * (layer === 0 ? rr(0.55, 1.05) : layer === 1 ? rr(0.2, 0.85) : rr(0.1, 0.45)),
          ph: rnd() * TAU, sp: rr(0.6, 2.4),
          tint: tintRoll < 0.1 ? 2 : tintRoll < 0.16 ? 3 : 0,
        })
      }
    }
    this.strands = strands
  }

  // ---------------------------------------------------------------- slots

  private renderSlot(s: Slot): void {
    const band = this.RO - this.R
    const h = s.hpx
    const sc = this.slotScale
    const c = s.c ?? document.createElement('canvas')
    c.width = Math.ceil(band * sc)
    c.height = Math.ceil((h + 2) * sc)
    const x = c.getContext('2d')!
    x.setTransform(sc, 0, 0, sc, 0, 0)
    x.clearRect(0, 0, band, h + 2)
    x.textBaseline = 'top'
    const p = this.palette
    const tints: RGB[] = [p.ink, p.ink, p.ink, p.ink, p.ink, p.ink, p.violet, p.violet, p.teal, p.olive]
    const rim = Math.max(3, band * 0.065)
    const dz0 = rim + 5
    const dz1 = band * 0.72
    const oz0 = band * 0.78
    const oz1 = band - rim - 4
    const split = rnd() < 0.45 && dz1 - dz0 > 56
    const blocks: Array<[number, number]> = []
    if (split) {
      const m = dz0 + (dz1 - dz0) * rr(0.42, 0.6)
      blocks.push([dz0, m], [m + rr(3, 7), dz1])
    } else blocks.push([dz0, dz1 - rr(0, 14)])
    for (const [b0, b1] of blocks) {
      const tint = pick(tints)
      const y0 = 1 + rr(0, 2)
      const y1 = h + 1 - rr(0, 2)
      x.save()
      x.beginPath()
      x.rect(b0, y0 - 0.5, b1 - b0, y1 - y0 + 1)
      x.clip()
      this.drawBlock(x, b0, b1, y0, y1, tint, y1 - y0)
      x.restore()
    }
    // 外侧索引列：编号 + 刻度组
    const pitch = rr(8, 12)
    x.font = `600 3.1px ${FONT}`
    for (let yy = rr(1, pitch); yy < h - 2; yy += pitch) {
      if (rnd() < 0.15) continue
      let xx = oz0 + rr(0, 3)
      if (rnd() < 0.45) {
        x.fillStyle = rgba(p.ink, rr(0.55, 0.95))
        x.fillText(String((rnd() * 999) | 0).padStart(3, '0'), xx, yy - 1)
        xx += 9
      }
      const n = 1 + ((rnd() * 3) | 0)
      for (let i = 0; i < n && xx < oz1; i++) {
        x.fillStyle = rgba(p.ink, rr(0.5, 0.95))
        x.fillRect(xx, yy, rr(1.2, 2.4), 1.2)
        xx += rr(2.4, 3.6)
      }
    }
    if (rnd() < 0.45) {
      x.fillStyle = rgba(p.ink, 0.7)
      for (let xx = dz0; xx < oz1; xx += rr(2.4, 4.5)) if (rnd() < 0.8) x.fillRect(xx, h + 0.4, 1.1, 1.1)
    }
    s.c = c
  }

  private header(c: CanvasRenderingContext2D, x0: number, x1: number, y: number, t: RGB): number {
    c.font = `700 4.3px ${FONT}`
    c.fillStyle = rgba(t, 0.95)
    c.fillText(pick(this.heads), x0, y)
    c.fillStyle = rgba(t, 0.55)
    c.fillText(String((rnd() * 99) | 0).padStart(2, '0'), x1 - 6, y)
    c.fillStyle = rgba(t, 0.3)
    c.fillRect(x0, y + 5.6, x1 - x0, 0.45)
    return y + 7.5
  }

  private strips(c: CanvasRenderingContext2D, x0: number, x1: number, y0: number, y1: number, pitch: number, t: RGB, mode: 'ragged' | 'cols' | 'solid', th: number): void {
    for (let lx = x0; lx < x1 - 1; lx += pitch) {
      if (mode === 'cols' && rnd() < 0.18) { lx += pitch * 0.8; continue }
      const len = (y1 - y0) * (mode === 'ragged' ? rr(0.35, 1) : rr(0.85, 1))
      const start = mode === 'ragged' && rnd() < 0.3 ? y0 + rr(0, (y1 - y0) * 0.3) : y0
      const lb = rr(0.55, 1)
      let y = start
      while (y < Math.min(y1, start + len)) {
        const cl = mode === 'solid' ? rr(2, 6) : rr(0.9, 2.2)
        if (rnd() < 0.9) { c.fillStyle = rgba(t, lb * rr(0.6, 1)); c.fillRect(lx, y, th, Math.min(cl, y1 - y)) }
        y += cl + (rnd() < 0.12 ? rr(1.5, 3) : rr(0.5, 0.9))
      }
    }
  }

  private drawBlock(c: CanvasRenderingContext2D, x0: number, x1: number, y0: number, y1: number, t: RGB, h: number): void {
    const p = this.palette
    const weights: Array<[string, number, number]> = [
      ['code', 16, 18], ['kv', 11, 0], ['spark', 9, 18], ['bars', 8, 20], ['prog', 7, 0], ['grid', 7, 0],
      ['gauge', 3, 16], ['wave', 4, 18], ['para', 12, 0], ['cols', 7, 0], ['barcode', 6, 0], ['matrix', 8, 0],
    ]
    let name = 'para'
    for (let tries = 0; tries < 8; tries++) {
      let r = rnd() * 98
      for (const [n, w] of weights) { r -= w; if (r <= 0) { name = n; break } }
      const need = weights.find((entry) => entry[0] === name)?.[2] ?? 0
      if (h >= need) break
      name = pick(['para', 'kv', 'matrix', 'barcode'])
    }
    switch (name) {
      case 'code': {
        let y = this.header(c, x0, x1, y0, t)
        c.font = `500 3.5px ${FONT}`
        let n = 1 + ((rnd() * 40) | 0)
        while (y < y1 - 3.5) {
          c.fillStyle = rgba(t, 0.3)
          c.fillText(String(n++).padStart(3, '0'), x0, y)
          let xx = x0 + 9
          const words = 1 + ((rnd() * 4) | 0)
          for (let i = 0; i < words && xx < x1 - 4; i++) {
            const w = pick(CODE_T)
            c.fillStyle = rgba(t, rnd() < 0.25 ? 1 : rr(0.5, 0.8))
            c.fillText(w, xx, y)
            xx += w.length * 2.15 + 2
          }
          y += 4.6
        }
        break
      }
      case 'kv': case 'gauge': {
        let left = x0
        if (name === 'gauge') {
          const r = Math.min(h / 2 - 1.5, 9)
          const gx = x0 + r + 1
          const gy = (y0 + y1) / 2
          const v = rnd()
          c.lineWidth = 1.2
          c.strokeStyle = rgba(t, 0.15); c.beginPath(); c.arc(gx, gy, r, 0, TAU); c.stroke()
          c.strokeStyle = rgba(t, 0.95); c.beginPath(); c.arc(gx, gy, r, -Math.PI / 2, -Math.PI / 2 + TAU * v); c.stroke()
          c.font = `700 ${Math.max(3.2, r * 0.55)}px ${FONT}`
          c.textAlign = 'center'; c.textBaseline = 'middle'
          c.fillStyle = rgba(t, 1); c.fillText(String((v * 100) | 0), gx, gy)
          c.textAlign = 'left'; c.textBaseline = 'top'
          left = gx + r + 4
          if (x1 - left < 20) break
        }
        let y = h > 18 && name === 'kv' ? this.header(c, left, x1, y0, t) : y0 + 1
        c.font = `500 3.6px ${FONT}`
        while (y < y1 - 4) {
          c.fillStyle = rgba(t, 0.5); c.fillText(pick(KEYS), left, y)
          const k = rnd()
          const v = k < 0.3 ? rnd().toFixed(3) : k < 0.6 ? String((rnd() * 9999) | 0) : (rnd() * 100).toFixed(1)
          c.fillStyle = rgba(t, 0.95); c.textAlign = 'right'; c.fillText(v, x1, y); c.textAlign = 'left'
          const bx = left + 14
          const bw = Math.max(0, x1 - left - 14 - v.length * 2.2 - 4)
          c.fillStyle = rgba(t, 0.15); c.fillRect(bx, y + 1.2, bw, 1.2)
          c.fillStyle = rgba(t, 0.7); c.fillRect(bx, y + 1.2, bw * rnd(), 1.2)
          y += 5.2
        }
        break
      }
      case 'spark': {
        const y = this.header(c, x0, x1, y0, t)
        const top = y + 1
        const bot = y1 - 2
        c.fillStyle = rgba(t, 0.18); c.fillRect(x0, bot, x1 - x0, 0.4); c.fillRect(x0, (top + bot) / 2, x1 - x0, 0.25)
        c.strokeStyle = rgba(t, 0.95); c.lineWidth = 0.55; c.beginPath()
        let v = rnd(); let lx = 0; let ly = 0
        for (let i = 0; i <= 40; i++) {
          v = clamp(v + gauss() * 0.22, 0, 1)
          lx = x0 + (x1 - x0) * i / 40; ly = bot - v * (bot - top)
          if (i) c.lineTo(lx, ly); else c.moveTo(lx, ly)
        }
        c.stroke()
        c.fillStyle = rgba(p.pink, 1); c.fillRect(lx - 0.9, ly - 0.9, 1.8, 1.8)
        break
      }
      case 'bars': {
        const y = this.header(c, x0, x1, y0, t)
        const n = 6 + ((rnd() * 10) | 0)
        const bh = (y1 - y - 1) / n
        c.font = `500 3px ${FONT}`
        for (let i = 0; i < n; i++) {
          const v = rr(0.1, 1)
          const yy = y + i * bh
          c.fillStyle = rgba(t, 0.35); c.fillText(String(i).padStart(2, '0'), x0, yy)
          c.fillStyle = rgba(t, v > 0.85 ? 1 : 0.65); c.fillRect(x0 + 7, yy + 0.4, (x1 - x0 - 7) * v, Math.max(0.8, bh - 1.2))
        }
        break
      }
      case 'prog': {
        let y = h > 18 ? this.header(c, x0, x1, y0, t) : y0 + 1
        c.font = `500 3.4px ${FONT}`
        while (y < y1 - 5) {
          const v = rnd()
          c.fillStyle = rgba(t, 0.55); c.fillText(pick(['user', 'ai', 'think', 'sync', 'fold', 'rank']), x0, y)
          c.fillStyle = rgba(t, 0.9); c.textAlign = 'right'; c.fillText(((v * 100) | 0) + '%', x1, y); c.textAlign = 'left'
          const bx = x0 + 15
          const bw = x1 - x0 - 26
          for (let i = 0; i < 12; i++) { c.fillStyle = rgba(t, i / 12 < v ? 0.85 : 0.14); c.fillRect(bx + i * bw / 12, y + 0.6, bw / 12 - 0.6, 2) }
          y += 5.4
        }
        break
      }
      case 'grid': {
        const y = h > 20 ? this.header(c, x0, x1, y0, t) : y0 + 1
        const pp = rr(2.4, 3.2)
        for (let yy = y; yy < y1 - pp + 0.5; yy += pp) for (let xx = x0; xx < x1 - pp + 0.5; xx += pp) {
          const v = rnd()
          c.fillStyle = v > 0.93 ? rgba(p.pink, 0.95) : rgba(t, 0.08 + v * v * 0.8)
          c.fillRect(xx, yy, pp - 0.6, pp - 0.6)
        }
        break
      }
      case 'wave': {
        const y = this.header(c, x0, x1, y0, t)
        const mid = (y + y1) / 2
        const amp = (y1 - y) * 0.38
        const f1 = rr(0.15, 0.4)
        const f2 = rr(0.5, 1.2)
        const ph = rnd() * 6
        for (const [a, k] of [[0.95, 1], [0.4, -0.6]] as const) {
          c.strokeStyle = rgba(t, a); c.lineWidth = 0.5; c.beginPath()
          for (let xx = x0; xx <= x1; xx += 0.8) {
            const yy = mid + amp * k * (Math.sin(xx * f1 + ph) * 0.7 + Math.sin(xx * f2) * 0.3)
            if (xx === x0) c.moveTo(xx, yy); else c.lineTo(xx, yy)
          }
          c.stroke()
        }
        break
      }
      case 'cols': this.strips(c, x0, x1, y0, y1, rr(3.6, 4.6), t, 'cols', 1.5); break
      case 'barcode': this.strips(c, x0, x1, y0, y1, rr(3.2, 4.2), t, 'solid', 1.8); break
      case 'matrix': {
        const pp = rr(2.1, 2.6)
        const dens = rr(0.35, 0.65)
        for (let yy = y0; yy < y1 - 1; yy += pp) for (let xx = x0; xx < x1; xx += pp) {
          if (rnd() < dens) { c.fillStyle = rgba(t, rr(0.5, 1)); c.fillRect(xx, yy, 1.4, 1.4) }
        }
        break
      }
      default: this.strips(c, x0, x1, y0, y1, rr(2.6, 3.4), t, 'ragged', 1.3)
    }
  }

  // ---------------------------------------------------------------- actors

  private newRunner(): Runner {
    const R = this.R
    const a0 = rr(-0.9, 0.9)
    const a1 = a0 + rr(0.3, 1.8) * (rnd() < 0.5 ? 1 : -1)
    const r0 = R * Math.sqrt(rr(0.1, 0.95))
    const r1 = R * Math.sqrt(rr(0.1, 0.95))
    const k = rnd()
    return {
      x0: Math.cos(a0) * r0, y0: Math.sin(a0) * r0, x1: Math.cos(a1) * r1, y1: Math.sin(a1) * r1,
      t: rnd(), sp: rr(0.1, 0.3), len: rr(0.04, 0.14), tint: rnd() < 0.15 ? 1 : 0, mode: k < 0.35 ? 0 : 1,
    }
  }

  private spawnComet(big = false): void {
    // 从环内深处射向内缘的一组平行亮线（在环的局部坐标系里）
    const R = this.R
    const a1 = rr(-this.thV * 0.85, this.thV * 0.85)
    const a0 = a1 + rr(-0.9, 0.9)
    const r0 = R * rr(0.05, 0.55)
    const x0 = Math.cos(a0) * r0
    const y0 = Math.sin(a0) * r0
    const x1 = Math.cos(a1) * (R - 3)
    const y1 = Math.sin(a1) * (R - 3)
    const len = Math.hypot(x1 - x0, y1 - y0) || 1
    const roll = rnd()
    this.comets.push({
      x0, y0, x1, y1, nx: -(y1 - y0) / len, ny: (x1 - x0) / len,
      lines: big ? 3 + ((rnd() * 6) | 0) : 2 + ((rnd() * 4) | 0), gap: rr(1.2, 2.4),
      t: 0, dur: rr(0.45, 1.0), tint: roll < 0.18 ? 1 : roll < 0.3 ? 2 : 0, w: big ? rr(0.8, 1.5) : rr(0.5, 1.1),
    })
    if (this.comets.length > 80) this.comets.splice(0, this.comets.length - 80)
  }

  private newFlyer(init = false, burstAngle?: number): Flyer {
    const burst = burstAngle !== undefined
    const a = burst ? burstAngle + rr(-0.012, 0.012) : rr(-this.thS, this.thS)
    const span = this.RMAX - this.RO
    return {
      a, r: init ? this.RO + rnd() * span : this.RO + rr(0, 20),
      sp: burst ? rr(260, 520) : rr(70, 240), len: burst ? rr(18, 60) : rr(6, 34),
      life: 1, tint: rnd() < 0.12 ? 2 : rnd() < 0.08 ? 3 : 0, burst,
    }
  }

  private spawnFlyBurst(): void {
    const a = rr(-this.thS * 0.9, this.thS * 0.9)
    const n = 5 + ((rnd() * 10) | 0)
    for (let i = 0; i < n; i++) this.flyers.push(this.newFlyer(false, a))
    if (this.flyers.length > 260) this.flyers.splice(0, this.flyers.length - 260)
  }

  private newHaze(init = false): Haze {
    return { a: rr(-this.thS * 0.8, this.thS * 0.8), w: rr(0.006, 0.03), len: rr(0.3, 0.95), life: rr(1.5, 4.5), age: init ? rnd() * 2 : 0 }
  }

  private flashSlotAt(angle: number): void {
    let best: Slot | null = null
    let bd = 9
    for (const s of this.slots) {
      let d = (s.a + this.ringRot - angle) % TAU
      if (d > Math.PI) d -= TAU
      if (d < -Math.PI) d += TAU
      if (Math.abs(d) < bd) { bd = Math.abs(d); best = s }
    }
    if (best && bd < 0.1) best.flash = Math.max(best.flash, 0.9)
  }

  // ---------------------------------------------------------------- rhythm

  private ringMove(fast = false): void {
    const r = rnd()
    let d: number
    let dur: number
    let ease = easeIO
    if (fast || r < 0.22) { d = rr(0.5, 1.0); dur = rr(0.7, 1.05) }
    else if (r < 0.64) { d = rr(0.08, 0.26); dur = rr(0.18, 0.38); ease = easeOX }
    else { d = rr(0.03, 0.1); dur = rr(0.3, 0.6) }
    if (rnd() < 0.08) d = -d * 0.5
    this.rot = { from: this.ringRot, to: this.ringRot + d, t: 0, dur, ease }
  }

  private onBeat(big = false): void {
    this.sinceBeat = 0
    this.beatN++
    if (big || this.beatN % 2 === 0) this.ringMove(big)
    const n = Math.round((this.beatN % 4 === 0 ? 4 : 1.4) * rr(0.6, 1.4))
    for (let i = 0; i < n; i++) this.spawnComet(this.beatN % 4 === 0)
    if (this.beatN % 4 === 0 || big) this.layerEnv = this.layerEnv.map(() => rr(0.6, 1))
    if (rnd() < 0.6 || big) this.spawnFlyBurst()
    const nh = this.beatN % 4 === 0 ? 2 + ((rnd() * 3) | 0) : (rnd() * 2) | 0
    for (let i = 0; i < nh; i++) this.hazes.push(this.newHaze())
    if (this.hazes.length > 18) this.hazes.splice(0, this.hazes.length - 18)
    if (rnd() < 0.7) this.flashSlotAt(rr(-this.thV * 0.8, this.thV * 0.8))
  }

  private update(dt: number): void {
    this.beatT -= dt
    this.sinceBeat += dt
    if (this.beatT <= 0) {
      this.beatT += PATTERN[this.beatI++ % PATTERN.length] * 0.92 / TEMPO
      this.onBeat()
    }
    this.env = Math.exp(-this.sinceBeat * 4.5)
    this.surge = Math.max(0, this.surge - dt * 0.9)
    const rot = this.rot
    if (rot.t < rot.dur) {
      rot.t += dt
      this.ringRot = rot.from + (rot.to - rot.from) * rot.ease(Math.min(1, rot.t / rot.dur))
    } else this.ringRot += 0.012 * dt
    this.webRot += dt * (0.012 + this.env * 0.02)
    for (const r of this.runners) {
      const boost = r.mode === 1 ? 1 + this.env * 3 : 1
      r.t += r.sp * boost * dt
      if (r.t > 1 + r.len) Object.assign(r, this.newRunner(), { t: -r.len })
    }
    for (const c of this.comets) c.t += dt / c.dur
    this.comets = this.comets.filter((c) => c.t < 1.35)
    const span = this.RMAX - this.RO
    for (const f of this.flyers) {
      f.r += f.sp * dt * (1 + this.env * 0.8)
      if (f.burst) f.life -= dt * 0.6
    }
    this.flyers = this.flyers.map((f) => (f.r - this.RO > span || f.life <= 0) ? (f.burst ? null : this.newFlyer()) : f)
      .filter((f): f is Flyer => f !== null)
    for (const h of this.hazes) h.age += dt
    this.hazes = this.hazes.filter((h) => h.age < h.life)
  }

  // ---------------------------------------------------------------- drawing

  private draw(dt: number): void {
    const { ctx: S, W, H, dpr, palette: p, cx, cy, R, RO } = this
    S.setTransform(dpr, 0, 0, dpr, 0, 0)
    S.globalCompositeOperation = 'source-over'
    S.globalAlpha = 1
    S.fillStyle = p.bg
    S.fillRect(0, 0, W, H)
    const add: GlobalCompositeOperation = p.additive ? 'lighter' : 'source-over'
    const energy = clamp(this.env + this.surge * 0.8, 0, 1.6)
    // 亮底不是叠加混合，线条要吃更重的 alpha 才看得见
    const lum = p.additive ? 1 : 1.75

    // 1) 环内织网（两层：常亮底网 + 随拍闪烁层）
    if (this.web && this.webPulse) {
      S.save()
      S.translate(cx, cy)
      S.beginPath(); S.arc(0, 0, R - 1, 0, TAU); S.clip()
      S.rotate(this.webRot)
      S.globalAlpha = p.additive ? 0.95 : 0.8
      S.drawImage(this.web, -R, -R, R * 2, R * 2)
      S.globalCompositeOperation = add
      S.globalAlpha = 0.08 + 0.3 * energy
      S.drawImage(this.webPulse, -R, -R, R * 2, R * 2)
      S.globalAlpha = 1
      S.restore()
    }

    // 2) 跑动亮线 + 成组光束（同时写入发光缓冲）
    const glow = this.glow
    const g = glow && p.additive ? glow.getContext('2d') : null
    if (g && glow) {
      g.setTransform(1, 0, 0, 1, 0, 0)
      g.clearRect(0, 0, glow.width, glow.height)
      g.setTransform(1 / 3, 0, 0, 1 / 3, 0, 0)
    }
    const tintOf = (i: number): RGB => i === 1 ? p.pink : i === 2 ? p.violet : i === 3 ? p.teal : p.ink
    S.save()
    S.translate(cx, cy)
    S.rotate(this.webRot)
    S.globalCompositeOperation = add
    S.lineCap = 'round'
    for (const r of this.runners) {
      const t0 = clamp(r.t - r.len, 0, 1)
      const t1 = clamp(r.t, 0, 1)
      if (t1 <= t0) continue
      S.strokeStyle = rgba(tintOf(r.tint), Math.min(1, (0.55 + 0.35 * this.env) * lum))
      S.lineWidth = 0.7
      S.beginPath()
      S.moveTo(r.x0 + (r.x1 - r.x0) * t0, r.y0 + (r.y1 - r.y0) * t0)
      S.lineTo(r.x0 + (r.x1 - r.x0) * t1, r.y0 + (r.y1 - r.y0) * t1)
      S.stroke()
    }
    S.restore()

    const drawComets = (c2: CanvasRenderingContext2D, alphaK: number, widthK: number): void => {
      c2.save()
      c2.translate(cx, cy)
      c2.lineCap = 'round'
      for (const c of this.comets) {
        const head = Math.min(1, c.t)
        const tail = clamp(c.t - 0.3, 0, 1)
        const fade = c.t > 1 ? 1 - (c.t - 1) / 0.35 : 1
        if (head <= tail || fade <= 0) continue
        const tint = tintOf(c.tint)
        for (let i = 0; i < c.lines; i++) {
          const off = (i - (c.lines - 1) / 2) * c.gap
          const ox = c.nx * off
          const oy = c.ny * off
          const hx = c.x0 + (c.x1 - c.x0) * head + ox
          const hy = c.y0 + (c.y1 - c.y0) * head + oy
          const tx = c.x0 + (c.x1 - c.x0) * tail + ox
          const ty = c.y0 + (c.y1 - c.y0) * tail + oy
          const grad = c2.createLinearGradient(tx, ty, hx, hy)
          grad.addColorStop(0, rgba(tint, 0))
          grad.addColorStop(1, rgba(tint, (0.85 - i * 0.04) * fade * alphaK))
          c2.strokeStyle = grad
          c2.lineWidth = c.w * widthK
          c2.beginPath(); c2.moveTo(tx, ty); c2.lineTo(hx, hy); c2.stroke()
        }
      }
      c2.restore()
    }
    S.save(); S.globalCompositeOperation = add; drawComets(S, 1, 1); S.restore()
    if (g) drawComets(g, 1, 3)

    // 3) 环外放射光束
    const strandPass = (c2: CanvasRenderingContext2D, glowPass: boolean): void => {
      c2.save()
      c2.translate(cx, cy)
      c2.lineCap = 'butt'
      const span = this.RMAX - RO
      const t = performance.now() / 1000
      // 根部亮、远端衰减：一条径向渐变喂给整层光束
      const gradFor = (alpha: number): CanvasGradient => {
        const grad = c2.createRadialGradient(0, 0, RO, 0, 0, RO + span)
        grad.addColorStop(0, rgba(p.ink, alpha))
        grad.addColorStop(0.16, rgba(p.ink, alpha * 0.5))
        grad.addColorStop(0.55, rgba(p.ink, alpha * 0.14))
        grad.addColorStop(1, rgba(p.ink, 0))
        return grad
      }
      const alphas = [0.055, 0.15, 0.38].map((a) => Math.min(0.92, a * lum))
      const grads = [gradFor(alphas[0]), gradFor(alphas[1]), gradFor(alphas[2])]
      for (const layer of [0, 1, 2]) {
        if (glowPass && layer === 0) continue
        const le = this.layerEnv[layer]
        c2.beginPath()
        let count = 0
        for (const s of this.strands) {
          if (s.layer !== layer) continue
          const wobble = 0.7 + 0.3 * Math.sin(t * s.sp + s.ph)
          const L = span * s.base * wobble * (0.6 + 0.4 * le * (0.6 + energy * 0.7))
          if (L < 4) continue
          const ca = Math.cos(s.a)
          const sa = Math.sin(s.a)
          const r0 = RO + 5
          c2.moveTo(ca * r0, sa * r0)
          c2.lineTo(ca * (r0 + L), sa * (r0 + L))
          count++
        }
        if (!count) continue
        c2.strokeStyle = grads[layer]
        c2.globalAlpha = clamp((0.75 + 0.35 * energy) * (glowPass ? 1 : 1), 0, 1)
        c2.lineWidth = (layer === 0 ? 0.5 : layer === 1 ? 0.8 : 1.6) * (glowPass ? 3 : 1)
        c2.stroke()
        c2.globalAlpha = 1
      }
      // 少量彩色主光束
      for (const s of this.strands) {
        if (!s.tint || s.layer === 0) continue
        const L = span * s.base * (0.72 + 0.28 * Math.sin(t * s.sp + s.ph)) * (0.7 + 0.4 * energy)
        c2.strokeStyle = rgba(tintOf(s.tint), glowPass ? 0.5 * lum : Math.min(1, 0.75 * lum))
        c2.lineWidth = glowPass ? 3 : 1
        c2.beginPath()
        c2.moveTo(Math.cos(s.a) * (RO + 5), Math.sin(s.a) * (RO + 5))
        c2.lineTo(Math.cos(s.a) * (RO + 5 + L), Math.sin(s.a) * (RO + 5 + L))
        c2.stroke()
      }
      c2.restore()
    }

    // 宽光带（扇形渐变）
    S.save()
    S.globalCompositeOperation = add
    for (const h of this.hazes) {
      const k = Math.sin(Math.PI * clamp(h.age / h.life, 0, 1))
      const L = (this.RMAX - RO) * h.len
      const grad = S.createRadialGradient(cx, cy, RO, cx, cy, RO + L)
      grad.addColorStop(0, rgba(p.ink, 0.16 * k * lum))
      grad.addColorStop(0.5, rgba(p.violet, 0.07 * k * lum))
      grad.addColorStop(1, rgba(p.ink, 0))
      S.fillStyle = grad
      S.beginPath()
      S.arc(cx, cy, RO + L, h.a - h.w, h.a + h.w)
      S.arc(cx, cy, RO + 4, h.a + h.w, h.a - h.w, true)
      S.closePath()
      S.fill()
    }
    S.restore()

    S.save(); S.globalCompositeOperation = add; strandPass(S, false); S.restore()
    if (g) strandPass(g, true)

    // 飞出的流线
    S.save()
    S.translate(cx, cy)
    S.globalCompositeOperation = add
    S.lineCap = 'butt'
    for (const f of this.flyers) {
      const ca = Math.cos(f.a)
      const sa = Math.sin(f.a)
      const k = f.burst ? clamp(f.life, 0, 1) : 0.55
      S.strokeStyle = rgba(tintOf(f.tint), Math.min(1, k * (f.burst ? 0.95 : 0.6) * lum))
      S.lineWidth = f.burst ? 1.1 : 0.6
      S.beginPath()
      S.moveTo(ca * f.r, sa * f.r)
      S.lineTo(ca * (f.r + f.len), sa * (f.r + f.len))
      S.stroke()
    }
    S.restore()

    // 发光缓冲叠加
    if (g && glow) {
      S.save()
      S.globalCompositeOperation = 'lighter'
      S.filter = 'blur(5px)'
      S.globalAlpha = 0.22 + 0.22 * energy
      S.drawImage(glow, 0, 0, W, H)
      S.filter = 'none'
      S.restore()
    }

    // 4) 环带：底色 + 数据块 + 内外缘细线 + 标尺
    this.drawRing(dt)

    // 5) 暗角：把舞台四角压暗，让环带从黑里浮出来
    if (p.additive) {
      S.save()
      const vignette = S.createRadialGradient(cx + R * 0.6, cy, R * 0.2, cx + R * 0.6, cy, Math.max(W, H) * 0.95)
      vignette.addColorStop(0, 'rgba(0,0,0,0)')
      vignette.addColorStop(1, 'rgba(0,0,0,.62)')
      S.fillStyle = vignette
      S.fillRect(0, 0, W, H)
      S.restore()
    }

    // 6) 根部闪光
    if (energy > 0.05) {
      S.save()
      S.globalCompositeOperation = add
      const grad = S.createRadialGradient(cx, cy, RO, cx, cy, RO + 46)
      grad.addColorStop(0, rgba(p.ink, 0.1 * energy))
      grad.addColorStop(1, rgba(p.ink, 0))
      S.fillStyle = grad
      S.beginPath()
      S.arc(cx, cy, RO + 46, -this.thS, this.thS)
      S.arc(cx, cy, RO, this.thS, -this.thS, true)
      S.closePath()
      S.fill()
      S.restore()
    }
  }

  private drawRing(dt: number): void {
    const { ctx: S, cx, cy, R, RO, palette: p, W, H } = this
    const band = RO - R
    const add: GlobalCompositeOperation = p.additive ? 'lighter' : 'source-over'
    S.save()
    S.translate(cx, cy)
    // 遮挡阴影
    const shadow = S.createRadialGradient(0, 0, R - 26, 0, 0, R)
    shadow.addColorStop(0, rgba(p.additive ? [0, 0, 0] : p.ink, 0))
    shadow.addColorStop(1, rgba(p.additive ? [0, 0, 0] : p.ink, p.additive ? 0.65 : 0.08))
    S.fillStyle = shadow
    S.beginPath(); S.arc(0, 0, R, -this.thV, this.thV); S.arc(0, 0, R - 26, this.thV, -this.thV, true); S.closePath(); S.fill()
    S.beginPath(); S.arc(0, 0, RO, 0, TAU); S.arc(0, 0, R, 0, TAU, true)
    S.fillStyle = p.band
    S.fill('evenodd')

    const mid = R + band * 0.42
    let regen = 1
    for (const s of this.slots) {
      const A = s.a + this.ringRot
      if (s.flash > 0) s.flash = Math.max(0, s.flash - dt * 2.2)
      const sx = cx + Math.cos(A) * mid
      const sy = cy + Math.sin(A) * mid
      if (sx < -140 || sx > W + 140 || sy < -140 || sy > H + 140) continue
      if (!s.c || (regen > 0 && rnd() < 0.02)) { this.renderSlot(s); regen-- }
      const hh = s.hpx + 2
      S.save()
      S.rotate(A)
      S.drawImage(s.c!, R, -hh / 2, band, hh)
      if (!p.additive) {
        S.globalCompositeOperation = 'multiply'
        S.globalAlpha = 0.55
        S.drawImage(s.c!, R, -hh / 2, band, hh)
        S.globalAlpha = 1
        S.globalCompositeOperation = 'source-over'
      }
      if (s.flash > 0.02) {
        S.globalCompositeOperation = add
        S.globalAlpha = s.flash
        S.drawImage(s.c!, R, -hh / 2, band, hh)
        S.globalAlpha = 1
        S.globalCompositeOperation = 'source-over'
      }
      S.restore()
    }

    // 内外缘细线带：密集刻线给环边“厚度”
    const tick = (step: number, fn: (ca: number, sa: number, n: number) => void): void => {
      const n0 = Math.floor((-this.thV - 0.05 - this.ringRot) / step)
      const n1 = Math.ceil((this.thV + 0.05 - this.ringRot) / step)
      for (let n = n0; n <= n1; n++) { const a = n * step + this.ringRot; fn(Math.cos(a), Math.sin(a), n) }
    }
    const RB = Math.max(3, band * 0.065)
    S.beginPath()
    tick(0.14 * Math.PI / 180, (ca, sa, n) => {
      const m = ((n % 6) + 6) % 6
      const li = m === 0 ? RB : RB * (0.5 + 0.35 * hash(n))
      const lo = m === 0 ? RB : RB * (0.5 + 0.35 * hash(n + 77))
      S.moveTo(ca * (R + 1.5), sa * (R + 1.5)); S.lineTo(ca * (R + 1.5 + li), sa * (R + 1.5 + li))
      S.moveTo(ca * (RO - 1.5), sa * (RO - 1.5)); S.lineTo(ca * (RO - 1.5 - lo), sa * (RO - 1.5 - lo))
    })
    if (p.additive) {
      S.globalCompositeOperation = 'lighter'
      S.strokeStyle = rgba(p.ink, 0.1); S.lineWidth = 4.5; S.stroke()
      S.strokeStyle = rgba(p.ink, 0.14); S.lineWidth = 1.4; S.stroke()
      S.globalCompositeOperation = 'source-over'
    }
    S.strokeStyle = rgba(p.ink, 0.92); S.lineWidth = 0.55; S.stroke()

    const arc = (r: number, lw: number, a: number): void => {
      S.strokeStyle = rgba(p.ink, a); S.lineWidth = lw
      S.beginPath(); S.arc(0, 0, r, -this.thV, this.thV); S.stroke()
    }
    arc(R, 1.5, 1); arc(R + RB + 3, 0.6, 0.6); arc(RO - RB - 3, 0.6, 0.55)
    if (p.additive) { S.globalCompositeOperation = 'lighter'; arc(RO, 3.5, 0.1); S.globalCompositeOperation = 'source-over' }
    arc(RO, 1.3, 0.95)
    S.beginPath()
    tick(1 * Math.PI / 180, (ca, sa) => { S.moveTo(ca * (R - 2), sa * (R - 2)); S.lineTo(ca * (R - 5), sa * (R - 5)) })
    tick(0.25 * Math.PI / 180, (ca, sa, n) => {
      const m = ((n % 20) + 20) % 20
      const L = m === 0 ? 9 : m % 5 === 0 ? 5 : 2.5
      S.moveTo(ca * (RO + 2), sa * (RO + 2)); S.lineTo(ca * (RO + 2 + L), sa * (RO + 2 + L))
    })
    S.strokeStyle = rgba(p.ink, 0.5); S.lineWidth = 0.6; S.stroke()
    S.restore()
  }

  // ---------------------------------------------------------------- loop

  private paintStill(): void {
    if (!this.W) return
    // 预热几步，让光束长度、飞线分布接近动态时的样子
    for (let i = 0; i < 40; i++) this.update(1 / 30)
    this.draw(0)
  }

  private schedule(): void {
    const shouldRun = !this.still && this.visible && document.visibilityState !== 'hidden' && this.W > 0
    if (shouldRun && !this.running) {
      this.running = true
      this.last = performance.now()
      const loop = (now: number): void => {
        if (!this.running) return
        const dt = Math.min(0.05, (now - this.last) / 1000)
        this.last = now
        this.update(dt)
        this.draw(dt)
        this.raf = requestAnimationFrame(loop)
      }
      this.raf = requestAnimationFrame(loop)
    } else if (!shouldRun && this.running) {
      this.running = false
      cancelAnimationFrame(this.raf)
    }
  }
}
