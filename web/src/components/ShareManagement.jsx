import React, { useEffect, useState } from 'react';
import { loadSession } from '../api/slopify.js';
import { t } from '../i18n.js';

export default function ShareManagement({ admin = false }) {
  const [items, setItems] = useState([]), [error, setError] = useState('');
  const load = async () => {
    const s = loadSession(); if (!s?.token) return;
    const r = await fetch(`${String(s.baseUrl || '').replace(/\/+$/, '')}/api/${admin ? 'admin/shares' : 'shares'}`, { headers: { Authorization: `Bearer ${s.token}` } });
    if (!r.ok) { setError(t('Could not load shares')); return; }
    setItems(((await r.json()).items || []).map((item) => ({ ...item, url: item.url?.startsWith('http') ? item.url : `${String(s.baseUrl || window.location.origin).replace(/\/+$/, '')}${item.url || ''}` }))); setError('');
  };
  useEffect(() => { load().catch(() => setError(t('Could not load shares'))); }, [admin]);
  const mutate = async (item, method, body) => {
    const s = loadSession();
    const r = await fetch(`${String(s.baseUrl || '').replace(/\/+$/, '')}/api/shares/${encodeURIComponent(item.id)}`, { method, headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!r.ok) setError(t('Could not update share')); else await load();
  };
  return <section className="settings-section"><h2>{admin ? t('All shared links') : t('My shared links')}</h2>
    {error && <p className="settings-hint" role="alert">{error}</p>}
    {!items.length && !error && <p className="settings-hint">{t('No shared links yet.')}</p>}
    {items.map((s) => <div className="settings-row" key={s.id} style={{ alignItems: 'flex-start', gap: 12 }}>
      <div style={{ minWidth: 0, flex: 1 }}><b>{s.resourceType}: {s.resourceId}</b>{admin && <div className="settings-hint">{s.owner}</div>}
        <div className="settings-hint">{new Date(s.createdAt).toLocaleDateString()} · {t('expires')} {new Date(s.expiresAt).toLocaleDateString()} · {s.allowDownload ? t('downloads on') : t('downloads off')} · {t('views')} {s.viewCount} · {t('plays')} {s.playCount}{s.lastAccessedAt ? ` · ${t('last accessed')} ${new Date(s.lastAccessedAt).toLocaleDateString()}` : ''}</div>
        <a href={s.url} target="_blank" rel="noreferrer" style={{ overflowWrap: 'anywhere' }}>{s.url}</a>
      </div>
      {!s.revokedAt && <div className="settings-actions"><button className="btn-secondary" onClick={async () => { await navigator.clipboard.writeText(s.url); }}>{t('Copy link')}</button>
        <button className="btn-secondary" onClick={() => { const days=Number(prompt(t('New expiry in days'), '7')); if(days>0)mutate(s,'PATCH',{expiresAt:Date.now()+days*86400000}); }}>{t('Edit expiry')}</button>
        <button className="btn-secondary" onClick={() => mutate(s,'PATCH',{revoked:true})}>{t('Revoke')}</button>
        <button className="btn-secondary" onClick={() => mutate(s,'DELETE')}>{t('Delete')}</button></div>}
      {s.revokedAt && <span className="settings-hint">{t('Revoked')}</span>}
    </div>)}
  </section>;
}
