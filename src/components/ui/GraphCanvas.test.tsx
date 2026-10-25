import { render } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { GraphCanvas } from './GraphCanvas'

type Options = { elements: { data: Record<string, unknown> }[]; layout: { name: string } }

const created = vi.hoisted(() => [] as Options[])

vi.mock('cytoscape', () => {
  const collection = {
    removeClass: () => collection,
    addClass: () => collection,
    forEach: () => undefined,
    unselect: () => undefined,
    nonempty: () => false,
  }
  return {
    default: (options: Options) => {
      created.push(options)
      return {
        on: () => undefined,
        destroy: () => undefined,
        batch: (fn: () => void) => fn(),
        nodes: () => collection,
        getElementById: () => collection,
        animate: () => undefined,
      }
    },
  }
})

beforeEach(() => {
  created.length = 0
})

describe('GraphCanvas', () => {
  it('drops edges to nodes it does not draw and sizes nodes by weight', () => {
    render(
      <GraphCanvas
        nodes={[
          { id: 'a', label: 'A', weight: 9 },
          { id: 'b', label: 'B', weight: 0 },
        ]}
        edges={[
          { id: 'a-b', source: 'a', target: 'b' },
          { id: 'a-x', source: 'a', target: 'x' },
        ]}
      />,
    )
    const [options] = created
    const edges = options.elements.filter((el) => 'source' in el.data)
    expect(edges.map((el) => el.data.id)).toEqual(['a-b'])
    const sizes = options.elements.filter((el) => !('source' in el.data)).map((el) => el.data.size)
    expect(sizes[0]).toBeGreaterThan(sizes[1] as number)
    expect(options.layout.name).toBe('cose')
  })

  it('falls back to a grid past the force-layout limit', () => {
    const nodes = Array.from({ length: 301 }, (_, i) => ({ id: `n${i}`, label: `${i}` }))
    render(<GraphCanvas nodes={nodes} edges={[]} />)
    expect(created[0].layout.name).toBe('grid')
  })
})
