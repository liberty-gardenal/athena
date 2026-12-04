/**
 * Claude in Chrome from a chat: the flag that loads the integration, and the rule for which
 * browser it may touch. The extension can be signed in on several browsers and several computers
 * of the same account at once, and left alone Claude takes whichever answers — sometimes someone
 * else's machine.
 */

export const CHROME_PROMPT = `# Browser (Claude in Chrome)

You can act in the person's real browser through the claude-in-chrome tools. Several browsers, on several computers, may be connected to this account, and some belong to other people.

- Before the first browser action of the conversation, call list_connected_browsers.
- Use only a browser that is local to this computer. Never select or act in a browser on another computer unless the person names that computer in this conversation.
- With exactly one local browser, select it and say which one in one short line. With several local browsers, ask the person which one, listing them by name, and wait. With none, say so and ask them to open the browser where the Claude extension is signed in; do not fall back to another computer.
- When the person names a browser or profile ("the Brave one", "the work Chrome"), select that one, and keep to it for the rest of the conversation unless they say otherwise.
- Work in a tab you open yourself; leave the person's other tabs alone.`

/** `--chrome` for a chat allowed into the browser, unless the tab's own flags already decide. */
export function chromeLaunchArgs(
  on: boolean | undefined,
  existing: readonly string[] = [],
): string[] {
  if (!on || existing.some((arg) => arg === '--chrome' || arg === '--no-chrome')) return []
  return ['--chrome']
}

/** Adds the browser rule to the chat's `--append-system-prompt`, next to whatever is there. */
export function withChromePrompt(args: readonly string[], on: boolean | undefined): string[] {
  if (!on) return [...args]
  const at = args.indexOf('--append-system-prompt')
  if (at >= 0 && args[at + 1] !== undefined) {
    const next = [...args]
    next[at + 1] = `${args[at + 1]}\n\n${CHROME_PROMPT}`
    return next
  }
  return [...args, '--append-system-prompt', CHROME_PROMPT]
}
