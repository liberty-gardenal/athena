import { describe, expect, it } from 'vitest'

import { readSignIn } from './HermesMotor'

const LINK =
  'https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a&response_type=code&scope=user%3Ainference&code_challenge=abc123&code_challenge_method=S256&state=STATE42'

describe('readSignIn', () => {
  it('keeps a link whole when the output arrived cut in the middle of it', () => {
    // How the PTY delivered it: the read ended inside the URL.
    const chunks = [
      '\x1b[1mOpen this link in your browser:\x1b[0m\r\n  ' + LINK.slice(0, 120),
      LINK.slice(120) + '\r\n',
      'Authorization code: ',
    ]
    const { link, lines } = readSignIn(chunks.join(''))
    expect(link).toBe(LINK)
    expect(lines.at(-1)).toBe('Authorization code:')
  })

  it('takes the newest link after a retry and finds a device code', () => {
    const raw = `${LINK}\r\nexpired\r\n${LINK.replace('STATE42', 'STATE43')}\r\nEnter code WXYZ-1234\r\n`
    const { link, code } = readSignIn(raw)
    expect(link?.endsWith('state=STATE43')).toBe(true)
    expect(code).toBe('WXYZ-1234')
  })
})
