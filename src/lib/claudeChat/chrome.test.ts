import { describe, expect, it } from 'vitest'

import { CHROME_PROMPT, chromeLaunchArgs, withChromePrompt } from './chrome'

describe('chromeLaunchArgs', () => {
  it('adds --chrome only for a chat allowed into the browser', () => {
    expect(chromeLaunchArgs(true)).toEqual(['--chrome'])
    expect(chromeLaunchArgs(false)).toEqual([])
    expect(chromeLaunchArgs(undefined)).toEqual([])
  })

  it("leaves the tab's own choice alone", () => {
    expect(chromeLaunchArgs(true, ['--no-chrome'])).toEqual([])
    expect(chromeLaunchArgs(true, ['--chrome'])).toEqual([])
  })
})

describe('withChromePrompt', () => {
  it('joins the browser rule to a prompt that is already there', () => {
    const args = withChromePrompt(
      ['--agents', '{}', '--append-system-prompt', 'Lead the team.'],
      true,
    )
    expect(args).toEqual([
      '--agents',
      '{}',
      '--append-system-prompt',
      `Lead the team.\n\n${CHROME_PROMPT}`,
    ])
  })

  it('adds the rule on its own when there is no prompt, and nothing when the browser is off', () => {
    expect(withChromePrompt([], true)).toEqual(['--append-system-prompt', CHROME_PROMPT])
    expect(withChromePrompt(['--agents', '{}'], false)).toEqual(['--agents', '{}'])
  })

  it('keeps Claude off browsers on other computers', () => {
    expect(CHROME_PROMPT).toContain('list_connected_browsers')
    expect(CHROME_PROMPT).toContain('Never select or act in a browser on another computer')
  })
})
