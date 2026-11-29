// App updates from the GitHub repository, for the accounts allowed to have them. The app asks with
// its Athena session. A private repository is read with a token that stays on this server; a
// public one needs none and its files are served from their public addresses. Installers are not
// proxied: the app is redirected to the address GitHub serves each one from.

const CACHE_MS = 5 * 60 * 1000

export function createUpdates({ fetchImpl = fetch, now = () => Date.now(), token, repo, api }) {
  let cached = null // { at, release, manifest }

  const headers = (accept) => ({
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    accept,
    'user-agent': 'athena-sync',
    'x-github-api-version': '2022-11-28',
  })

  async function latestRelease() {
    if (cached && now() - cached.at < CACHE_MS) return cached
    const response = await fetchImpl(`${api}/repos/${repo}/releases/latest`, {
      headers: headers('application/vnd.github+json'),
    })
    if (response.status === 404) {
      cached = { at: now(), release: null, manifest: null }
      return cached
    }
    if (!response.ok) throw new Error(`github_${response.status}`)
    const release = await response.json()
    const assets = Array.isArray(release.assets) ? release.assets : []
    const manifestAsset = assets.find((asset) => asset.name === 'latest.json')
    let manifest = null
    if (manifestAsset) {
      // A public file is fetched like any download, which costs none of the API rate limit.
      const file = token
        ? await fetchImpl(manifestAsset.url, { headers: headers('application/octet-stream') })
        : await fetchImpl(manifestAsset.browser_download_url, {
            headers: { 'user-agent': 'athena-sync' },
          })
      if (!file.ok) throw new Error(`github_${file.status}`)
      manifest = await file.json()
    }
    cached = { at: now(), release: { ...release, assets }, manifest }
    return cached
  }

  return {
    /** The updater manifest with each installer pointing here, or null when there is none. */
    async manifest(origin) {
      const { release, manifest } = await latestRelease()
      if (!release || !manifest || typeof manifest.platforms !== 'object') return null
      const byName = new Map(release.assets.map((asset) => [asset.name, asset]))
      const platforms = {}
      for (const [platform, entry] of Object.entries(manifest.platforms)) {
        const name = decodeURIComponent(
          String(entry?.url ?? '')
            .split('/')
            .pop() ?? '',
        )
        const asset = byName.get(name)
        if (!asset || typeof entry.signature !== 'string') continue
        platforms[platform] = {
          signature: entry.signature,
          url: `${origin}/updates/download/${asset.id}`,
        }
      }
      return { ...manifest, platforms }
    },

    /** GitHub's temporary address for one installer of the latest release. */
    async downloadUrl(assetId) {
      const { release } = await latestRelease()
      const asset = release?.assets.find((item) => String(item.id) === String(assetId))
      if (!asset) return null
      if (!token) return asset.browser_download_url ?? null
      const response = await fetchImpl(asset.url, {
        headers: headers('application/octet-stream'),
        redirect: 'manual',
      })
      const location = response.headers.get('location')
      if (response.status >= 300 && response.status < 400 && location) return location
      return null
    },
  }
}
