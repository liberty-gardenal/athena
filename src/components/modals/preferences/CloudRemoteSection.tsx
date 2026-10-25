import { Cloud, QrCode, Smartphone } from 'lucide-react'
import { useEffect, useState } from 'react'

import { useCloudRelayStore } from '../../../hooks/useCloudRelay'
import { useT } from '../../../lib/i18n'
import { cloudRelayPairing, type CloudRelayPairing } from '../../../lib/tauri/cloudRelay'
import { useCloudSyncStore } from '../../../stores/cloudSyncStore'
import { useProjectsStore } from '../../../stores/projectsStore'
import controls from '../controls.module.css'
import styles from './RemoteControlPage.module.css'
import { StateNotice } from '../../ui/StateNotice'
import { SettingsSection } from './primitives'

/**
 * Remote through the cloud: Athena connects out to the sync server's relay and the phone opens a
 * web page there, signed in to the same account by scanning a QR code. Nothing here listens on
 * the network, and only devices of this account ever see the chats.
 */
export function CloudRemoteSection() {
  const t = useT()
  const enabled = useProjectsStore((s) => s.preferences.cloudRemote === true)
  const setPreferences = useProjectsStore((s) => s.setPreferences)
  const account = useCloudSyncStore((s) => s.status)
  const refreshAccount = useCloudSyncStore((s) => s.refreshStatus)
  const { connected, error, phones } = useCloudRelayStore()
  const [pairing, setPairing] = useState<CloudRelayPairing | null>(null)
  const [pairingError, setPairingError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    void refreshAccount()
  }, [refreshAccount])

  useEffect(() => {
    if (!pairing) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [pairing])

  const secondsLeft = pairing ? Math.max(0, Math.round((pairing.expiresAt - now) / 1000)) : 0
  const signedIn = account?.connected === true

  const pair = async () => {
    setPairingError(null)
    try {
      setPairing(await cloudRelayPairing())
      setNow(Date.now())
    } catch (cause) {
      setPairingError(String(cause))
    }
  }

  return (
    <SettingsSection
      id="cloud-remote"
      title={t('cloudRemote.title')}
      description={t('cloudRemote.description')}
    >
      <div className={styles.cloudRow}>
        <Cloud size={16} />
        <div className={styles.cloudCopy}>
          <strong>
            {!signedIn
              ? t('cloudRemote.needAccount')
              : !enabled
                ? t('cloudRemote.off')
                : connected
                  ? t('cloudRemote.on', { phones: String(phones) })
                  : t('cloudRemote.connecting')}
          </strong>
          <span>{signedIn ? (account?.login ?? '') : t('cloudRemote.needAccountHint')}</span>
        </div>
        <button
          type="button"
          className={`${controls.btn} ${controls.btnSm} ${enabled ? '' : controls.btnPrimary}`}
          disabled={!signedIn}
          onClick={() => {
            setPairing(null)
            setPreferences({ cloudRemote: !enabled })
          }}
        >
          {enabled ? t('cloudRemote.turnOff') : t('cloudRemote.turnOn')}
        </button>
      </div>
      {enabled && error && !connected ? (
        <StateNotice
          kind="error"
          compact
          title={t('cloudRemote.connectionFailed')}
          hint={error}
          action={{
            label: t('cloudRemote.reconnect'),
            run: () => {
              // Off then on restarts the relay client with a fresh session check.
              setPreferences({ cloudRemote: false })
              window.setTimeout(() => setPreferences({ cloudRemote: true }), 300)
            },
          }}
        />
      ) : null}

      {enabled && signedIn ? (
        <div className={styles.cloudPair}>
          {pairing && secondsLeft > 0 ? (
            <>
              <img
                className={styles.cloudQr}
                alt={t('cloudRemote.qrAlt')}
                src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(pairing.qrSvg)}`}
              />
              <div className={styles.cloudCopy}>
                <strong>{t('cloudRemote.scan')}</strong>
                <span>{t('cloudRemote.expires', { seconds: String(secondsLeft) })}</span>
              </div>
            </>
          ) : (
            <>
              <Smartphone size={16} />
              <div className={styles.cloudCopy}>
                <strong>{t('cloudRemote.pairTitle')}</strong>
                <span>{t('cloudRemote.pairHint')}</span>
              </div>
              <button
                type="button"
                className={`${controls.btn} ${controls.btnSm}`}
                onClick={() => void pair()}
              >
                <QrCode size={13} />
                {t('cloudRemote.pair')}
              </button>
            </>
          )}
        </div>
      ) : null}
      {pairingError ? (
        <StateNotice
          kind="error"
          compact
          title={t('cloudRemote.pairFailed')}
          hint={pairingError}
          onRetry={() => void pair()}
        />
      ) : null}
      <p className={styles.startupNote}>{t('cloudRemote.note')}</p>
    </SettingsSection>
  )
}
