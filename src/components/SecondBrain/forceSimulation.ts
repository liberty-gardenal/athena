/**
 * A small force-directed layout in the spirit of d3-force: springs along links, repulsion between
 * notes, a gentle pull to the centre, and cooling until it settles. Repulsion only looks at nearby
 * notes through a grid, so a tick stays cheap with thousands of notes.
 */

export type ForceNode = { id: string; weight?: number }
export type ForceEdge = { source: string; target: string }

const LINK_DISTANCE = 34
const REPULSION = -46
/** Repulsion reaches this far; past it, the centre pull keeps clusters together. */
const CUTOFF = 160
const CELL = CUTOFF / 2
const CENTER_PULL = 0.035
const VELOCITY_DECAY = 0.42
const ALPHA_DECAY = 1 - Math.pow(0.001, 1 / 280)
const ALPHA_MIN = 0.004

export class ForceSimulation {
  readonly x: Float64Array
  readonly y: Float64Array
  private readonly vx: Float64Array
  private readonly vy: Float64Array
  private readonly fixed: Uint8Array
  /** Scratch for the repulsion grid, allocated once. */
  private readonly cellOf: Int32Array
  private readonly order: Int32Array
  /** Links by node index, without self-loops or repeats. */
  readonly links: [number, number][]
  private readonly linkStrength: Float64Array
  private readonly linkBias: Float64Array
  alpha = 1

  constructor(nodes: readonly ForceNode[], edges: readonly ForceEdge[]) {
    const n = nodes.length
    this.x = new Float64Array(n)
    this.y = new Float64Array(n)
    this.vx = new Float64Array(n)
    this.vy = new Float64Array(n)
    this.fixed = new Uint8Array(n)
    this.cellOf = new Int32Array(n)
    this.order = new Int32Array(n)
    // Phyllotaxis start, like d3: deterministic and already spread out.
    const angle = Math.PI * (3 - Math.sqrt(5))
    for (let i = 0; i < n; i++) {
      const r = 10 * Math.sqrt(0.5 + i)
      this.x[i] = r * Math.cos(i * angle)
      this.y[i] = r * Math.sin(i * angle)
    }
    const index = new Map(nodes.map((node, i) => [node.id, i]))
    const seen = new Set<string>()
    const links: [number, number][] = []
    for (const edge of edges) {
      const a = index.get(edge.source)
      const b = index.get(edge.target)
      if (a === undefined || b === undefined || a === b) continue
      const key = a < b ? `${a}:${b}` : `${b}:${a}`
      if (seen.has(key)) continue
      seen.add(key)
      links.push([a, b])
    }
    this.links = links
    const degree = new Float64Array(n)
    for (const [a, b] of links) {
      degree[a] += 1
      degree[b] += 1
    }
    this.linkStrength = new Float64Array(links.length)
    this.linkBias = new Float64Array(links.length)
    links.forEach(([a, b], i) => {
      this.linkStrength[i] = 1 / Math.min(degree[a], degree[b])
      this.linkBias[i] = degree[a] / (degree[a] + degree[b])
    })
  }

  get settled(): boolean {
    return this.alpha < ALPHA_MIN
  }

  tick(): void {
    const { x, y, vx, vy, alpha } = this
    const n = x.length
    if (n === 0) {
      this.alpha = 0
      return
    }

    // Springs.
    for (let i = 0; i < this.links.length; i++) {
      const [a, b] = this.links[i]
      let dx = x[b] + vx[b] - x[a] - vx[a] || 1e-6
      let dy = y[b] + vy[b] - y[a] - vy[a] || 1e-6
      let l = Math.sqrt(dx * dx + dy * dy)
      l = ((l - LINK_DISTANCE) / l) * alpha * this.linkStrength[i]
      dx *= l
      dy *= l
      const bias = this.linkBias[i]
      vx[b] -= dx * bias
      vy[b] -= dy * bias
      vx[a] += dx * (1 - bias)
      vy[a] += dy * (1 - bias)
    }

    // Repulsion through a grid of cells half the cutoff wide, built with a counting sort into
    // typed arrays: no strings or maps per tick, which is what keeps a tick cheap.
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (let i = 0; i < n; i++) {
      if (x[i] < minX) minX = x[i]
      if (x[i] > maxX) maxX = x[i]
      if (y[i] < minY) minY = y[i]
      if (y[i] > maxY) maxY = y[i]
    }
    const cols = Math.min(512, Math.floor((maxX - minX) / CELL) + 1)
    const rows = Math.min(512, Math.floor((maxY - minY) / CELL) + 1)
    const cellOf = this.cellOf
    const counts = new Int32Array(cols * rows + 1)
    for (let i = 0; i < n; i++) {
      const gx = Math.min(cols - 1, Math.floor((x[i] - minX) / CELL))
      const gy = Math.min(rows - 1, Math.floor((y[i] - minY) / CELL))
      cellOf[i] = gy * cols + gx
      counts[cellOf[i] + 1] += 1
    }
    for (let c = 1; c < counts.length; c++) counts[c] += counts[c - 1]
    const order = this.order
    const fill = counts.slice(0, cols * rows)
    for (let i = 0; i < n; i++) order[fill[cellOf[i]]++] = i
    const cutoff2 = CUTOFF * CUTOFF
    for (let i = 0; i < n; i++) {
      const gx = cellOf[i] % cols
      const gy = (cellOf[i] - gx) / cols
      for (let ny = Math.max(0, gy - 2); ny <= Math.min(rows - 1, gy + 2); ny++) {
        for (let nx = Math.max(0, gx - 2); nx <= Math.min(cols - 1, gx + 2); nx++) {
          const cell = ny * cols + nx
          for (let k = counts[cell]; k < counts[cell + 1]; k++) {
            const j = order[k]
            if (j <= i) continue
            let dx = x[j] - x[i]
            let dy = y[j] - y[i]
            let d2 = dx * dx + dy * dy
            if (d2 >= cutoff2) continue
            if (d2 < 1) {
              // Coincident notes: nudge them apart deterministically.
              dx = ((i * 7919) % 13) / 13 - 0.5 || 0.3
              dy = ((j * 104729) % 17) / 17 - 0.5 || -0.3
              d2 = dx * dx + dy * dy
            }
            const w = (REPULSION * alpha) / d2
            vx[i] += dx * w
            vy[i] += dy * w
            vx[j] -= dx * w
            vy[j] -= dy * w
          }
        }
      }
    }

    // Centre pull, then move.
    for (let i = 0; i < n; i++) {
      if (this.fixed[i]) {
        vx[i] = 0
        vy[i] = 0
        continue
      }
      vx[i] -= x[i] * CENTER_PULL * alpha
      vy[i] -= y[i] * CENTER_PULL * alpha
      vx[i] *= 1 - VELOCITY_DECAY
      vy[i] *= 1 - VELOCITY_DECAY
      x[i] += vx[i]
      y[i] += vy[i]
    }
    this.alpha += (0 - this.alpha) * ALPHA_DECAY
  }

  /** Index of the note closest to (x, y) within `radius`, or -1. */
  nearest(px: number, py: number, radius: number): number {
    let best = -1
    let bestD = radius * radius
    for (let i = 0; i < this.x.length; i++) {
      const dx = this.x[i] - px
      const dy = this.y[i] - py
      const d = dx * dx + dy * dy
      if (d <= bestD) {
        best = i
        bestD = d
      }
    }
    return best
  }

  bounds(): { minX: number; minY: number; maxX: number; maxY: number } {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (let i = 0; i < this.x.length; i++) {
      minX = Math.min(minX, this.x[i])
      maxX = Math.max(maxX, this.x[i])
      minY = Math.min(minY, this.y[i])
      maxY = Math.max(maxY, this.y[i])
    }
    return Number.isFinite(minX)
      ? { minX, minY, maxX, maxY }
      : { minX: 0, minY: 0, maxX: 1, maxY: 1 }
  }

  /** Holds a note under the pointer while it is dragged. */
  pin(i: number, px: number, py: number): void {
    this.fixed[i] = 1
    this.x[i] = px
    this.y[i] = py
  }

  unpin(i: number): void {
    this.fixed[i] = 0
  }

  /** Lets the layout move again (after a drag) without restarting it from scratch. */
  reheat(alpha: number): void {
    this.alpha = Math.max(this.alpha, alpha)
  }
}
