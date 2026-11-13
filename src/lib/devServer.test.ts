import { describe, expect, it } from 'vitest'

import { findLocalUrl, pickRunScript, runScriptCommand } from './devServer'

const scripts = [
  { name: 'build', command: 'astro build' },
  { name: 'preview', command: 'astro preview' },
  { name: 'dev', command: 'astro dev' },
]

describe('pickRunScript', () => {
  it('prefers the saved script, then dev over other server scripts', () => {
    expect(pickRunScript(scripts, 'preview')?.name).toBe('preview')
    expect(pickRunScript(scripts)?.name).toBe('dev')
    expect(pickRunScript(scripts, 'gone')?.name).toBe('dev')
  })

  it('returns null when nothing starts a server', () => {
    expect(pickRunScript([{ name: 'build', command: 'tsc' }])).toBeNull()
  })
})

describe('runScriptCommand', () => {
  it('uses each package manager syntax', () => {
    expect(runScriptCommand('npm', 'dev')).toBe('npm run dev')
    expect(runScriptCommand('pnpm', 'dev')).toBe('pnpm dev')
    expect(runScriptCommand('yarn', 'dev')).toBe('yarn dev')
    expect(runScriptCommand('bun', 'dev')).toBe('bun run dev')
  })
})

describe('findLocalUrl', () => {
  it('reads Vite, Next and Astro banners through ANSI colors', () => {
    expect(
      findLocalUrl(
        '  \x1b[32m➜\x1b[39m  Local:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m',
      ),
    ).toBe('http://localhost:5173/')
    expect(findLocalUrl('  ➜  Local:   http://localhost:5173/')).toBe('http://localhost:5173/')
    expect(findLocalUrl('   - Local:        http://localhost:3000')).toBe('http://localhost:3000')
    expect(findLocalUrl('┃ Local    http://localhost:4321/')).toBe('http://localhost:4321/')
  })

  it('opens bind addresses as localhost', () => {
    expect(findLocalUrl('Listening on http://0.0.0.0:8080.')).toBe('http://localhost:8080')
    expect(findLocalUrl('server at http://[::]:3001/app')).toBe('http://localhost:3001/app')
  })

  it('ignores output without a local address', () => {
    expect(findLocalUrl('compiled in 120ms, see https://astro.build')).toBeNull()
  })
})
