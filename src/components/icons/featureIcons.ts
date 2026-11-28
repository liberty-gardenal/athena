import type { LucideIcon } from 'lucide-react'
import {
  KanbanSquare,
  AppWindow,
  Bot,
  Brain,
  BrainCircuit,
  Camera,
  Users,
  GitPullRequest,
  Plug,
  Share2,
  Sparkles,
  SquareMousePointer,
  SquareTerminal,
} from 'lucide-react'

import type { FeatureId } from '../../lib/types'

/** One glyph per concept, shared by the onboarding step and the Preferences page. */
export const FEATURE_ICONS: Record<FeatureId, LucideIcon> = {
  browser: AppWindow,
  mcp: Plug,
  playwright: SquareMousePointer,
  graphify: Share2,
  aiMemory: BrainCircuit,
  secondBrain: Brain,
  screenCapture: Camera,
  cousins: Users,
  kanban: KanbanSquare,
  gsdSync: Sparkles,
  prs: GitPullRequest,
  wsl: SquareTerminal,
  agentsPanel: Bot,
}
