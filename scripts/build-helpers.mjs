// Builds the helper programs a release ships next to the app (the Second Brain, screen capture and
// cousin agent MCP servers) and stages them as Tauri sidecars: `src-tauri/binaries/<name>-<triple>`,
// which `bundle.externalBin` in tauri.release.conf.json packs beside the app binary.
//
// Run by `beforeBuildCommand` of the release config, so `tauri build` provides the target triple.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HELPERS = ['athena-brain', 'athena-screen', 'athena-cousins']

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tauriDir = join(root, 'src-tauri')

const host = /host: (\S+)/.exec(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }))?.[1]
const triple = process.env.TAURI_ENV_TARGET_TRIPLE || host
if (!triple) throw new Error('Could not tell the target triple.')
const debug = process.env.TAURI_ENV_DEBUG === 'true'
const crossBuild = triple !== host

// The release config is what asks for the sidecars; the nested cargo run must not read it, or
// its build script would look for the very files this script is about to produce.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => key !== 'TAURI_CONFIG'),
)

// A release build of the app turns on `tauri/custom-protocol`; asking for the same here lets the
// app's own cargo run reuse everything this one compiles instead of building it all again.
const args = [
  'build',
  ...(debug ? [] : ['--release', '--features', 'tauri/custom-protocol']),
  ...HELPERS.flatMap((bin) => ['--bin', bin]),
]
if (crossBuild) args.push('--target', triple)
console.log(`[helpers] cargo ${args.join(' ')}`)
execFileSync('cargo', args, { cwd: tauriDir, env, stdio: 'inherit' })

const exe = triple.includes('windows') ? '.exe' : ''
const built = join(tauriDir, 'target', ...(crossBuild ? [triple] : []), debug ? 'debug' : 'release')
const staged = join(tauriDir, 'binaries')
mkdirSync(staged, { recursive: true })
for (const bin of HELPERS) {
  copyFileSync(join(built, `${bin}${exe}`), join(staged, `${bin}-${triple}${exe}`))
  console.log(`[helpers] ${bin}-${triple}${exe}`)
}
