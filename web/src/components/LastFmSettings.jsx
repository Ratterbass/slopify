import React, { useEffect, useState } from 'react';
import { t } from '../i18n.js';

export default function LastFmSettings({ jf }) {
  const [status, setStatus] = useState(null);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    setStatus(null);
    setUrl('');
    setError('');
    jf.lastFmStatus().then((value) => { if (active) setStatus(value); })
      .catch(() => { if (active) setError(t('Could not load Last.fm settings.')); });
    return () => { active = false; };
  }, [jf]);

  const run = async (action) => {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };
  return (
    <div className="settings-field" style={{ marginTop: 16 }}>
      <h3>Last.fm</h3>
      {status && !status.enabled && <p className="settings-hint">{t('Last.fm needs an API key and secret in the server configuration.')}</p>}
      {status?.enabled && !url && !status.username && (
        <button type="button" className="btn-secondary" disabled={busy}
          onClick={() => run(async () => setUrl((await jf.lastFmStart()).url))}>{t('Connect Last.fm')}</button>
      )}
      {url && <>
        <p className="settings-hint">{t('Approve access on Last.fm, then return here to finish connecting.')}</p>
        <div className="settings-actions">
          <a href={url} target="_blank" rel="noreferrer">{t('Open Last.fm')}</a>
          <button type="button" className="btn-secondary" disabled={busy}
            onClick={() => run(async () => { setStatus(await jf.lastFmFinish()); setUrl(''); })}>{t('Finish connecting')}</button>
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => setUrl('')}>{t('Cancel')}</button>
        </div>
      </>}
      {status?.username && <div className="settings-actions">
        <span className="settings-hint">{t('Scrobbling as {user}.', { user: status.username })}</span>
        <button type="button" className="btn-secondary" disabled={busy}
          onClick={() => run(async () => setStatus(await jf.lastFmDisconnect()))}>{t('Disconnect')}</button>
      </div>}
      {error && <p className="settings-hint" role="alert">{error}</p>}
    </div>
  );
}
