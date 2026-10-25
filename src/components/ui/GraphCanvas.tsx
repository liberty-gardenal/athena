import cytoscape from 'cytoscape'
import { useEffect, useMemo, useRef } from 'react'

export type GraphCanvasNode = {
  id: string
  label: string
  kind?: string | null
  /** Nodes of one group share a color (a folder of notes, a module of code). */
  group?: string | null
  /** Grows the node: backlinks for notes. */
  weight?: number
}

export type GraphCanvasEdge = { id: string; source: string; target: string; label?: string | null }

/** Force layout reads best up to here; past it a grid keeps the first paint fast. */
const COSE_NODE_LIMIT = 300

/** Theme colors the groups cycle through. */
const GROUP_TOKENS = [
  '--agent-claude',
  '--agent-codex',
  '--agent-hermes',
  '--agent-kimi',
  '--agent-antigravity',
  '--agent-grok',
  '--agent-opencode',
  '--agent-cursor',
  '--agent-kiro',
  '--agent-mimo',
]

function token(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value || fallback
}

function groupToken(group: string): string {
  let hash = 0
  for (let i = 0; i < group.length; i++) hash = (hash * 31 + group.charCodeAt(i)) >>> 0
  return GROUP_TOKENS[hash % GROUP_TOKENS.length]
}

/**
 * The graph drawing Graphify and the Second Brain share: cytoscape, colored from theme tokens,
 * laid out once without animation so it costs nothing while it sits on screen.
 */
export function GraphCanvas({
  nodes,
  edges,
  className,
  directed = true,
  colorByGroup = false,
  selected,
  highlighted,
  onSelect,
}: {
  nodes: GraphCanvasNode[]
  edges: GraphCanvasEdge[]
  className?: string
  directed?: boolean
  colorByGroup?: boolean
  selected?: string | null
  /** Nodes to stand out (search hits); the rest fade. */
  highlighted?: ReadonlySet<string> | null
  onSelect?: (id: string) => void
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const cyRef = useRef<cytoscape.Core | null>(null)
  const onSelectRef = useRef(onSelect)
  onSelectRef.current = onSelect

  const elements = useMemo<cytoscape.ElementDefinition[]>(() => {
    const ids = new Set(nodes.map((node) => node.id))
    const maxWeight = Math.max(1, ...nodes.map((node) => node.weight ?? 0))
    return [
      ...nodes.map((node) => ({
        data: {
          id: node.id,
          label: node.label,
          kind: node.kind ?? '',
          color: token(
            colorByGroup && node.group ? groupToken(node.group) : '--accent',
            token('--accent', '#6ea8fe'),
          ),
          size: 10 + Math.round(14 * Math.sqrt((node.weight ?? 0) / maxWeight)),
        },
      })),
      ...edges
        .filter((edge) => ids.has(edge.source) && ids.has(edge.target))
        .map((edge) => ({
          data: { id: edge.id, source: edge.source, target: edge.target, label: edge.label ?? '' },
        })),
    ]
  }, [nodes, edges, colorByGroup])

  useEffect(() => {
    const container = containerRef.current
    if (!container || elements.length === 0) return
    const nodeCount = elements.filter((element) => !('source' in element.data)).length
    const layout: cytoscape.LayoutOptions =
      nodeCount > COSE_NODE_LIMIT
        ? { name: 'grid', animate: false, condense: true }
        : { name: 'cose', animate: false, nodeDimensionsIncludeLabels: true }
    const border = token('--border', '#3a3a3a')
    const cy = cytoscape({
      container,
      elements,
      style: [
        {
          selector: 'node',
          style: {
            'background-color': 'data(color)',
            label: 'data(label)',
            color: token('--fg', '#e6e6e6'),
            'font-size': '9px',
            'text-valign': 'bottom',
            'text-halign': 'center',
            width: 'data(size)',
            height: 'data(size)',
            'text-max-width': '80px',
          },
        },
        {
          selector: 'edge',
          style: {
            width: 1,
            'line-color': border,
            'target-arrow-color': border,
            'target-arrow-shape': directed ? 'triangle' : 'none',
            'curve-style': directed ? 'bezier' : 'haystack',
            'arrow-scale': 0.7,
          },
        },
        {
          selector: 'node:selected',
          style: {
            'border-width': 2,
            'border-color': token('--accent-ring', token('--accent', '#6ea8fe')),
          },
        },
        { selector: '.faded', style: { opacity: 0.18 } },
        {
          selector: '.hit',
          style: { 'border-width': 2, 'border-color': token('--fg', '#e6e6e6') },
        },
      ],
      layout,
      wheelSensitivity: 3,
    })
    cy.on('tap', 'node', (event) => onSelectRef.current?.(event.target.id()))
    cyRef.current = cy
    return () => {
      cy.destroy()
      cyRef.current = null
    }
  }, [elements, directed])

  useEffect(() => {
    const cy = cyRef.current
    if (!cy) return
    cy.batch(() => {
      cy.nodes().removeClass('faded hit')
      if (highlighted && highlighted.size > 0) {
        cy.nodes().forEach((node) => {
          node.addClass(highlighted.has(node.id()) ? 'hit' : 'faded')
        })
      }
    })
  }, [highlighted, elements])

  useEffect(() => {
    const cy = cyRef.current
    if (!cy) return
    cy.nodes(':selected').unselect()
    if (!selected) return
    const node = cy.getElementById(selected)
    if (node.nonempty()) {
      node.select()
      cy.animate({ center: { eles: node } }, { duration: 0 })
    }
  }, [selected, elements])

  return <div ref={containerRef} className={className} data-testid="graph-canvas" />
}
