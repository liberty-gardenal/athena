/** Turning a vault note into something the Second Brain reader can show and follow. */

export const LINK_PREFIX = '#brain:'

/** Frontmatter off the top, so the reader starts at the content. */
export function splitFrontmatter(text: string): { frontmatter: string; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  return match
    ? { frontmatter: match[1], body: text.slice(match[0].length) }
    : { frontmatter: '', body: text }
}

/** `[[Target#Heading|alias]]` → a markdown link the reader turns into a jump to that note. */
export function linkifyWikilinks(markdown: string): string {
  return markdown.replace(
    /!?\[\[([^\]|#]+)(#[^\]|]*)?(\|[^\]]*)?\]\]/g,
    (_all, target, _h, alias) => {
      const label = (alias ? String(alias).slice(1) : String(target)).trim()
      // Embeds (![[...]]) show as a plain link too; the reader does not inline other notes.
      return `[${label.replace(/[[\]]/g, '')}](${LINK_PREFIX}${encodeURIComponent(String(target).trim())})`
    },
  )
}

/** The note a wikilink target names, matched by file name like Obsidian does. */
export function resolveTarget(target: string, paths: readonly string[]): string | null {
  const wanted = target.replace(/\.md$/i, '').toLowerCase()
  const byName = paths.find((path) => {
    const name = (path.split('/').pop() ?? path).replace(/\.md$/i, '').toLowerCase()
    return name === wanted
  })
  if (byName) return byName
  return paths.find((path) => path.replace(/\.md$/i, '').toLowerCase().endsWith(wanted)) ?? null
}
