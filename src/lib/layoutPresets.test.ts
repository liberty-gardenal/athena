import { describe, expect, it } from 'vitest'

import { createLayoutPresets } from './layoutPresets'

describe('layout presets', () => {
  const ids = ['a', 'b', 'c']
  const preset = (id: string) => createLayoutPresets(ids).find((p) => p.id === id)!

  it('puts every pane in one row, or in one column', () => {
    expect(preset('columns').layout).toMatchObject({ cols: 3, rows: 1 })
    expect(preset('rows').layout).toMatchObject({ cols: 1, rows: 3 })
  })

  it('offers fixed 2×2 to 4×4 grids that leave the rest free', () => {
    const grid = preset('grid-4')
    expect(grid.params).toEqual({ size: '4×4' })
    expect(grid.layout).toMatchObject({ cols: 4, rows: 4 })
    expect(grid.layout.cells.c).toEqual({ col: 3, row: 1, colSpan: 1, rowSpan: 1 })
  })

  it('grows a fixed grid by rows when there are more panes than cells', () => {
    const many = Array.from({ length: 6 }, (_, i) => `p${i}`)
    const grid = createLayoutPresets(many).find((p) => p.id === 'grid-2')!
    expect(grid.layout).toMatchObject({ cols: 2, rows: 3 })
  })
})
