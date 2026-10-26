import { describe, expect, it } from 'vitest'

import { ForceSimulation } from './forceSimulation'

function run(sim: ForceSimulation): number {
  let ticks = 0
  while (!sim.settled && ticks < 2000) {
    sim.tick()
    ticks += 1
  }
  return ticks
}

describe('force layout', () => {
  it('settles and pulls linked notes closer than unlinked ones', () => {
    const nodes = Array.from({ length: 40 }, (_, i) => ({ id: `n${i}` }))
    const edges = Array.from({ length: 19 }, (_, i) => ({ source: 'n0', target: `n${i + 1}` }))
    const sim = new ForceSimulation(nodes, edges)
    expect(run(sim)).toBeLessThan(400)
    expect(sim.settled).toBe(true)
    const distance = (a: number, b: number) => Math.hypot(sim.x[a] - sim.x[b], sim.y[a] - sim.y[b])
    const linked = Array.from({ length: 19 }, (_, i) => distance(0, i + 1))
    const unlinked = Array.from({ length: 20 }, (_, i) => distance(0, i + 20))
    const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length
    expect(mean(linked)).toBeLessThan(mean(unlinked))
  })

  it('drops self-links and repeats, and lays out a vault-sized graph quickly', () => {
    const nodes = Array.from({ length: 800 }, (_, i) => ({ id: `n${i}` }))
    const edges = [
      { source: 'n1', target: 'n1' },
      { source: 'n1', target: 'n2' },
      { source: 'n2', target: 'n1' },
      ...Array.from({ length: 2400 }, (_, i) => ({
        source: `n${i % 800}`,
        target: `n${(i * 37) % 800}`,
      })),
    ]
    const sim = new ForceSimulation(nodes, edges)
    expect(sim.links.some(([a, b]) => a === b)).toBe(false)
    const started = performance.now()
    run(sim)
    expect(performance.now() - started).toBeLessThan(4000)
    expect(Number.isFinite(sim.x[0])).toBe(true)
  })

  it('holds a dragged note in place and finds the note under the pointer', () => {
    const sim = new ForceSimulation([{ id: 'a' }, { id: 'b' }], [{ source: 'a', target: 'b' }])
    sim.pin(0, 100, 100)
    for (let i = 0; i < 20; i++) sim.tick()
    expect([sim.x[0], sim.y[0]]).toEqual([100, 100])
    expect(sim.nearest(101, 99, 5)).toBe(0)
    expect(sim.nearest(500, 500, 5)).toBe(-1)
  })
})
