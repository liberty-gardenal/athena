import { useEffect, useState } from 'react'

import { pickDirectory } from '../../../lib/dialog'
import { useT } from '../../../lib/i18n'
import { claudeMcpAddLine, secondBrainVault } from '../../../lib/secondBrain'
import { type BrainLaunch, brainLaunch, mcpUpsert, writeClipboardText } from '../../../lib/tauri'
import { useBrainStore } from '../../../stores/brainStore'
import { useProjectsStore } from '../../../stores/projectsStore'
import { useUiStore } from '../../../stores/uiStore'
import controls from '../controls.module.css'
import styles from './AiMemoryPanel.module.css'

/** Agents whose own global config gets the server, for sessions started outside Athena. */
const GLOBAL_AGENTS = ['claude', 'antigravity', 'kimi'] as const

/** Under the Second Brain toggle: which vault, how big, and how to reach it from anywhere. */
export function BrainPanel() {
  const t = useT()
  const setPreferences = useProjectsStore((s) => s.setPreferences)
  const chosen = useProjectsStore((s) => s.preferences.secondBrainVault)
  const stats = useBrainStore((s) => s.stats)
  const status = useBrainStore((s) => s.status)
  const binaryPath = useBrainStore((s) => s.binaryPath)
  const open = useBrainStore((s) => s.open)
  const pushToast = useUiStore((s) => s.pushToast)
  const [vault, setVault] = useState<string | null>(null)
  const [spec, setSpec] = useState<BrainLaunch | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let live = true
    void secondBrainVault().then(async (found) => {
      if (!live) return
      setVault(found)
      if (!found) return
      void open()
      // A user-wide registration has no single project: the server writes to the context that
      // owns the session's working directory, plus `_insights/`.
      const launch = await brainLaunch(found, null).catch(() => null)
      if (live) setSpec(launch ? { ...launch, args: [...launch.args, '--allow-write-cwd'] } : null)
    })
    return () => {
      live = false
    }
  }, [chosen, open])

  const choose = async () => {
    const picked = await pickDirectory({ defaultPath: vault ?? undefined })
    if (picked) setPreferences({ secondBrainVault: picked })
  }

  const registerEverywhere = async () => {
    if (!spec) return
    setBusy(true)
    try {
      for (const agent of GLOBAL_AGENTS) {
        await mcpUpsert(agent, 'global', null, {
          name: 'brain',
          transport: { kind: 'stdio', command: spec.command, args: spec.args },
        })
      }
      pushToast({ title: t('brain.title'), body: t('brain.registered') })
    } catch (cause) {
      pushToast({
        title: t('brain.title'),
        body: t('brain.registerError', { error: String(cause) }),
      })
    } finally {
      setBusy(false)
    }
  }

  const line = spec ? claudeMcpAddLine(spec) : null
  return (
    <div className={styles.panel}>
      <p className={styles.captures}>{t('brain.panelIntro')}</p>
      <p className={styles.state}>{vault ?? t('brain.noVaultTitle')}</p>
      {status === 'ready' && stats ? (
        <p className={styles.state}>
          {t('brain.panelStats', {
            notes: stats.notes,
            chunks: stats.chunks,
            mb: (stats.indexBytes / 1_048_576).toFixed(1),
          })}
        </p>
      ) : null}
      {binaryPath === null && status === 'ready' ? (
        <p className={styles.warning}>{t('brain.binaryMissingHint')}</p>
      ) : null}
      <div className={styles.actions}>
        <button type="button" className={controls.btn} onClick={() => void choose()}>
          {t('brain.chooseVault')}
        </button>
        {line ? (
          <button
            type="button"
            className={controls.btn}
            onClick={() => {
              void writeClipboardText(line).then(() =>
                pushToast({ title: t('brain.title'), body: t('brain.copied') }),
              )
            }}
            title={line}
          >
            {t('brain.copyCli')}
          </button>
        ) : null}
        {spec ? (
          <button
            type="button"
            className={controls.btn}
            disabled={busy}
            onClick={() => void registerEverywhere()}
          >
            {t('brain.registerGlobal')}
          </button>
        ) : null}
      </div>
    </div>
  )
}
