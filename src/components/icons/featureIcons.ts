import type { LucideIcon } from 'lucide-react'
import {
  AppWindow,
  Bot,
  Brain,
  BrainCircuit,
  Camera,
  Users,
  GitPullRequest,
  Network,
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
  orchestrator: Network,
  graphify: Share2,
  aiMemory: BrainCircuit,
  secondBrain: Brain,
  screenCapture: Camera,
  cousins: Users,
  gsdSync: Sparkles,
  prs: GitPullRequest,
  wsl: SquareTerminal,
  agentsPanel: Bot,
}
