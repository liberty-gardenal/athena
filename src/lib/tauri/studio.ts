import { invoke } from '@tauri-apps/api/core'

/** Studio: video-editing runs written by the corte-viral skill (`src-tauri/src/studio.rs`). */

export type StudioRun = {
  dir: string
  id: string
  name: string
  status: string
  perfil: string | null
  video: string | null
  updatedAt: string | null
  stages: [string, string][]
}

export type StudioOutput = {
  dir: string
  context: string
  slug: string
  videos: string[]
  captionMap: unknown
}

export type StudioRunDetail = {
  run: StudioRun
  manifest: Record<string, unknown>
  artifacts: Record<string, unknown>
  previews: string[]
  outputs: StudioOutput[]
  review: Record<string, unknown>
}

export type StudioProbe = { duration: number; fps: number; width: number; height: number }

export async function studioListRuns(roots: string[]): Promise<StudioRun[]> {
  return invoke<StudioRun[]>('studio_list_runs', { roots })
}

export async function studioReadRun(dir: string): Promise<StudioRunDetail> {
  return invoke<StudioRunDetail>('studio_read_run', { dir })
}

export async function studioWriteReview(dir: string, review: unknown): Promise<void> {
  await invoke('studio_write_review', { dir, review })
}

export async function studioWaveform(dir: string, media: string): Promise<string> {
  return invoke<string>('studio_waveform', { dir, media })
}

export async function studioProbe(dir: string, media: string): Promise<StudioProbe> {
  return invoke<StudioProbe>('studio_probe', { dir, media })
}
