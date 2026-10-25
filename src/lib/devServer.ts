import { stripInstallLogAnsi } from './agentInstall'

export type RunScript = { name: string; command: string }

/** Scripts that start a server, in the order Athena prefers them when none was picked. */
const SERVER_SCRIPTS = ['dev', 'start', 'serve', 'preview', 'develop']

export function pickRunScript(scripts: RunScript[], saved?: string): RunScript | null {
  if (saved) {
    const match = scripts.find((script) => script.name === saved)
    if (match) return match
  }
  for (const name of SERVER_SCRIPTS) {
    const match = scripts.find((script) => script.name === name)
    if (match) return match
  }
  return null
}

/** `npm run dev`, `pnpm dev`, `yarn dev` or `bun run dev`. */
export function runScriptCommand(manager: string, script: string): string {
  switch (manager) {
    case 'pnpm':
    case 'yarn':
      return `${manager} ${script}`
    case 'bun':
      return `bun run ${script}`
    default:
      return `npm run ${script}`
  }
}

const LOCAL_URL =
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d{2,5})(?:\/[^\s'"<>)]*)?/i

/**
 * The first local address a dev server prints ("Local: http://localhost:3000/"). `0.0.0.0` and
 * `[::]` are bind addresses, so they are opened as localhost.
 */
export function findLocalUrl(output: string): string | null {
  const match = LOCAL_URL.exec(stripInstallLogAnsi(output))
  if (!match) return null
  return match[0]
    .replace(/\/\/(?:0\.0\.0\.0|\[::1?\])/, '//localhost')
    .replace(/[.,;:]+$/, '')
}
