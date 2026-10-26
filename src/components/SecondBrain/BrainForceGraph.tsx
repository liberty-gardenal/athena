import { useEffect, useMemo, useRef } from 'react'

import { type ForceEdge, type ForceNode, ForceSimulation } from './forceSimulation'

export type BrainGraphNode = ForceNode & { label: string; group?: string | null }

/** Layout work per animation frame: the graph settles visibly and the window never stutters. */
const FRAME_BUDGET_MS = 9
const MIN_ZOOM = 0.15
const MAX_ZOOM = 6
/** Zoom past which every note shows its name. */
const ALL_LABELS_ZOOM = 2.2

function token(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value || fallback
}

type View = { x: number; y: number; k: number }

/**
 * The vault as a living graph, drawn on a canvas: notes settle under springs (links) and
 * repulsion, then the simulation stops and the canvas only redraws on interaction. Hovering a
 * note lights its connections; dragging moves it; wheel zooms; dragging the background pans.
 */
export function BrainForceGraph({
  nodes,
  edges,
  selected,
  highlighted,
  onSelect,
  className,
}: {
  nodes: BrainGraphNode[]
  edges: ForceEdge[]
  selected: string | null
  highlighted: ReadonlySet<string> | null
  onSelect: (id: string) => void
  className?: string
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const viewRef = useRef<View>({ x: 0, y: 0, k: 1 })
  const hoverRef = useRef<number>(-1)
  const frameRef = useRef<number | null>(null)
  /** Asks the canvas for one more frame; set while the graph is mounted. */
  const redrawRef = useRef<(() => void) | null>(null)
  const onSelectRef = useRef(onSelect)
  onSelectRef.current = onSelect
  const propsRef = useRef({ selected, highlighted })
  propsRef.current = { selected, highlighted }

  const sim = useMemo(() => new ForceSimulation(nodes, edges), [nodes, edges])
  const neighbors = useMemo(() => {
    const out: number[][] = nodes.map(() => [])
    for (const edge of sim.links) {
      out[edge[0]].push(edge[1])
      out[edge[1]].push(edge[0])
    }
    return out
  }, [nodes, sim])
  const indexOf = useMemo(() => new Map(nodes.map((node, i) => [node.id, i])), [nodes])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const colors = {
      node: token('--fg-muted', '#9a9a9a'),
      strong: token('--fg', '#e6e6e6'),
      edge: token('--border-strong', '#3a3a3a'),
      accent: token('--accent', '#8b7cf6'),
      label: token('--fg', '#e6e6e6'),
      dim: token('--fg-faint', '#555'),
      bg: token('--bg', '#111'),
    }
    let width = 0
    let height = 0
    let fitted = false

    const radius = (i: number) => 2.2 + Math.sqrt(nodes[i].weight ?? 0) * 1.4

    const toScreen = (i: number): [number, number] => {
      const v = viewRef.current
      return [sim.x[i] * v.k + v.x, sim.y[i] * v.k + v.y]
    }

    const fit = () => {
      if (!width || !height || nodes.length === 0) return
      const box = sim.bounds()
      const span = Math.max(box.maxX - box.minX, box.maxY - box.minY, 1)
      const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, (Math.min(width, height) * 0.86) / span))
      viewRef.current = {
        k,
        x: width / 2 - ((box.minX + box.maxX) / 2) * k,
        y: height / 2 - ((box.minY + box.maxY) / 2) * k,
      }
      fitted = true
    }

    const draw = () => {
      const { selected: picked, highlighted: hits } = propsRef.current
      const dpr = window.devicePixelRatio || 1
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, width, height)
      const v = viewRef.current
      const focus =
        hoverRef.current >= 0 ? hoverRef.current : picked ? (indexOf.get(picked) ?? -1) : -1
      const lit = new Set<number>()
      if (focus >= 0) {
        lit.add(focus)
        for (const n of neighbors[focus]) lit.add(n)
      }
      const searching = hits && hits.size > 0

      // Edges: faint everywhere, in the accent color around the focused note.
      ctx.lineWidth = Math.max(0.4, 0.7 * Math.min(1, v.k))
      ctx.strokeStyle = colors.edge
      ctx.globalAlpha = focus >= 0 ? 0.18 : 0.45
      ctx.beginPath()
      for (const [a, b] of sim.links) {
        if (focus >= 0 && (a === focus || b === focus)) continue
        const [ax, ay] = toScreen(a)
        const [bx, by] = toScreen(b)
        ctx.moveTo(ax, ay)
        ctx.lineTo(bx, by)
      }
      ctx.stroke()
      if (focus >= 0) {
        ctx.globalAlpha = 0.9
        ctx.strokeStyle = colors.accent
        ctx.lineWidth = 1.2
        ctx.beginPath()
        for (const n of neighbors[focus]) {
          const [ax, ay] = toScreen(focus)
          const [bx, by] = toScreen(n)
          ctx.moveTo(ax, ay)
          ctx.lineTo(bx, by)
        }
        ctx.stroke()
      }

      // Nodes.
      for (let i = 0; i < nodes.length; i++) {
        const [x, y] = toScreen(i)
        if (x < -20 || y < -20 || x > width + 20 || y > height + 20) continue
        const isHit = searching && hits.has(nodes[i].id)
        const faded = (focus >= 0 && !lit.has(i)) || (searching && !isHit)
        ctx.globalAlpha = faded ? 0.25 : 1
        ctx.fillStyle =
          i === focus || isHit ? colors.accent : lit.has(i) ? colors.strong : colors.node
        ctx.beginPath()
        ctx.arc(x, y, radius(i) * Math.max(0.6, Math.min(1.6, v.k)), 0, Math.PI * 2)
        ctx.fill()
      }

      // Labels: the focused note and its neighbours, search hits, big hubs, or all when close.
      ctx.globalAlpha = 1
      ctx.textAlign = 'center'
      ctx.textBaseline = 'top'
      for (let i = 0; i < nodes.length; i++) {
        const weight = nodes[i].weight ?? 0
        const show =
          v.k >= ALL_LABELS_ZOOM ||
          lit.has(i) ||
          (searching && hits.has(nodes[i].id)) ||
          (focus < 0 && !searching && weight >= 12 && v.k >= 0.6)
        if (!show) continue
        const [x, y] = toScreen(i)
        if (x < -80 || y < -20 || x > width + 80 || y > height + 20) continue
        const main = i === focus
        ctx.font = `${main ? 600 : 400} ${main ? 13 : 11}px var(--font-sans), system-ui, sans-serif`
        ctx.fillStyle = main ? colors.label : focus >= 0 && !lit.has(i) ? colors.dim : colors.label
        ctx.globalAlpha = main ? 1 : 0.85
        const text = nodes[i].label.length > 32 ? `${nodes[i].label.slice(0, 31)}…` : nodes[i].label
        ctx.fillText(text, x, y + radius(i) * Math.min(1.6, v.k) + 3)
      }
      ctx.globalAlpha = 1
    }

    const schedule = () => {
      if (frameRef.current !== null) return
      frameRef.current = requestAnimationFrame(step)
    }

    // Runs only while the layout is moving; afterwards each change asks for one frame.
    const step = () => {
      frameRef.current = null
      if (!sim.settled) {
        const started = performance.now()
        do sim.tick()
        while (!sim.settled && performance.now() - started < FRAME_BUDGET_MS)
        if (!fitted) fit()
      }
      draw()
      if (!sim.settled) schedule()
    }

    const resize = () => {
      const rect = canvas.getBoundingClientRect()
      const dpr = window.devicePixelRatio || 1
      width = rect.width
      height = rect.height
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      if (!fitted || sim.settled) fit()
      schedule()
    }
    const observer = new ResizeObserver(resize)
    observer.observe(canvas)

    const pointAt = (event: { clientX: number; clientY: number }) => {
      const rect = canvas.getBoundingClientRect()
      return [event.clientX - rect.left, event.clientY - rect.top] as const
    }
    const nodeAt = (sx: number, sy: number) => {
      const v = viewRef.current
      return sim.nearest((sx - v.x) / v.k, (sy - v.y) / v.k, 10 / v.k)
    }

    let drag: { kind: 'node'; index: number } | { kind: 'pan'; x: number; y: number } | null = null
    let moved = false

    const onPointerDown = (event: PointerEvent) => {
      const [sx, sy] = pointAt(event)
      const hit = nodeAt(sx, sy)
      moved = false
      canvas.setPointerCapture(event.pointerId)
      drag = hit >= 0 ? { kind: 'node', index: hit } : { kind: 'pan', x: sx, y: sy }
    }
    const onPointerMove = (event: PointerEvent) => {
      const [sx, sy] = pointAt(event)
      if (drag?.kind === 'pan') {
        moved = true
        viewRef.current = {
          ...viewRef.current,
          x: viewRef.current.x + sx - drag.x,
          y: viewRef.current.y + sy - drag.y,
        }
        drag = { kind: 'pan', x: sx, y: sy }
        schedule()
        return
      }
      if (drag?.kind === 'node') {
        moved = true
        const v = viewRef.current
        sim.pin(drag.index, (sx - v.x) / v.k, (sy - v.y) / v.k)
        sim.reheat(0.25)
        schedule()
        return
      }
      const hit = nodeAt(sx, sy)
      if (hit !== hoverRef.current) {
        hoverRef.current = hit
        canvas.style.cursor = hit >= 0 ? 'pointer' : 'grab'
        schedule()
      }
    }
    const onPointerUp = (event: PointerEvent) => {
      if (drag?.kind === 'node') {
        sim.unpin(drag.index)
        if (!moved) onSelectRef.current(nodes[drag.index].id)
      }
      drag = null
      canvas.releasePointerCapture(event.pointerId)
    }
    const onLeave = () => {
      if (hoverRef.current !== -1) {
        hoverRef.current = -1
        schedule()
      }
    }
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const [sx, sy] = pointAt(event)
      const v = viewRef.current
      const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, v.k * Math.exp(-event.deltaY * 0.0015)))
      viewRef.current = { k, x: sx - ((sx - v.x) / v.k) * k, y: sy - ((sy - v.y) / v.k) * k }
      schedule()
    }

    canvas.addEventListener('pointerdown', onPointerDown)
    canvas.addEventListener('pointermove', onPointerMove)
    canvas.addEventListener('pointerup', onPointerUp)
    canvas.addEventListener('pointerleave', onLeave)
    canvas.addEventListener('wheel', onWheel, { passive: false })
    redrawRef.current = schedule
    schedule()
    return () => {
      redrawRef.current = null
      observer.disconnect()
      canvas.removeEventListener('pointerdown', onPointerDown)
      canvas.removeEventListener('pointermove', onPointerMove)
      canvas.removeEventListener('pointerup', onPointerUp)
      canvas.removeEventListener('pointerleave', onLeave)
      canvas.removeEventListener('wheel', onWheel)
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
  }, [sim, nodes, neighbors, indexOf])

  // A new selection or search only needs one redraw.
  useEffect(() => {
    redrawRef.current?.()
  }, [selected, highlighted])

  return <canvas ref={canvasRef} className={className} data-testid="brain-graph" />
}
