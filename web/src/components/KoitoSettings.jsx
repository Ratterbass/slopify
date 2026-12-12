import React, { useEffect, useState } from 'react';
import { t } from '../i18n.js';

export default function KoitoSettings({ jf }) {
  const [status, setStatus] = useState(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    setStatus(null);
    setToken('');
    setError('');
    jf.koitoStatus().then((value) => { if (active) setStatus(value); })
      .catch(() => { if (active) setError(t('Could not load Koito settings.')); });
    return () => { active = false; };
  }, [jf]);

  const run = async (action) => {
    setBusy(true);
    setError('');
    try { setStatus(await action()); setToken(''); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };

  return (
    <div className="settings-field" style={{ marginTop: 16 }}>
      <h3>Koito</h3>
      {status && !status.enabled && <p className="settings-hint">{t('Koito is not configured on this server.')}</p>}
      {status?.enabled && <>
        <p className="settings-hint">{t('Send eligible plays to your Koito server. Get the API key from Koito Settings → API Keys.')}</p>
        {status.connected && <p className="settings-hint">{t('Koito is connected. Enter a key below to replace it.')}</p>}
        <label>{t('Koito API key')}</label>
        <input className="settings-input" type="password" value={token} onChange={(e) => setToken(e.target.value)} spellCheck="false" autoCapitalize="none" autoComplete="new-password" />
        <div className="settings-actions" style={{ marginTop: 8 }}>
          <button type="button" className="btn-secondary" disabled={busy || !token.trim()}
            onClick={() => run(() => jf.koitoSave(token.trim()))}>{t('Save Koito key')}</button>
          {status.connected && <button type="button" className="btn-secondary" disabled={busy}
            onClick={() => run(() => jf.koitoDisconnect())}>{t('Disconnect')}</button>}
        </div>
      </>}
      {error && <p className="settings-hint" role="alert">{error}</p>}
    </div>
  );
}
