import React, { useEffect, useRef, useState } from 'react';
import { loadSession } from '../api/slopify.js';
import { t } from '../i18n.js';
import '../styles/share.css';

const defaults = { expiryDays: 7, allowDownload: false, allowOriginal: false, showSharedBy: true, maxPlays: null };
const baseUrl = (s) => String(s?.baseUrl || window.location.origin).replace(/\/+$/, '');
const emitToast = (message) => window.dispatchEvent(new CustomEvent('slopify:toast', { detail: message }));
const dateValue = (days) => {
  const d = new Date(Date.now() + days * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export default function ShareDialog({ prefs = {} }) {
  const [request, setRequest] = useState(null),
    [form, setForm] = useState(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [qr, setQr] = useState('');
  const panel = useRef(null),
    opener = useRef(null),
    titleId = useRef(`share-title-${Math.random().toString(36).slice(2)}`);
  const userDefaults = { ...defaults, ...(prefs.shareDefaults || {}) };
  useEffect(() => {
    const open = (e) => {
      opener.current = document.activeElement;
      const req = e.detail || {};
      const existing = req.share;
      const days = existing
        ? Math.max(1, Math.ceil((existing.expiresAt - Date.now()) / 86400000))
        : userDefaults.expiryDays;
      setRequest(req);
      setQr('');
      setError('');
      setForm({
        days,
        customDate: dateValue(days),
        allowDownload: existing?.allowDownload ?? userDefaults.allowDownload,
        allowOriginal: existing?.allowOriginal ?? userDefaults.allowOriginal,
        password: '',
        description: existing?.description || '',
        maxPlays: existing?.maxPlays ?? userDefaults.maxPlays ?? '',
        share: existing || null,
        url: existing?.url || '',
      });
      requestAnimationFrame(() => panel.current?.querySelector('button, input, select')?.focus());
    };
    window.addEventListener('slopify:share-request', open);
    return () => window.removeEventListener('slopify:share-request', open);
  }, [userDefaults.expiryDays, userDefaults.allowDownload, userDefaults.allowOriginal, userDefaults.maxPlays]);
  useEffect(() => {
    if (!request) return undefined;
    const old = document.body.style.overflow,
      oldPadding = document.body.style.paddingRight;
    const scrollBar = window.innerWidth - document.documentElement.clientWidth;
    if (scrollBar > 0) document.body.style.paddingRight = `${scrollBar}px`;
    document.body.style.overflow = 'hidden';
    const key = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
      if (e.key !== 'Tab' || !panel.current) return;
      const nodes = [
        ...panel.current.querySelectorAll(
          'button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href]',
        ),
      ].filter((x) => x.offsetParent !== null);
      if (!nodes.length) return;
      const first = nodes[0],
        last = nodes[nodes.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', key);
    return () => {
      document.body.style.overflow = old;
      document.body.style.paddingRight = oldPadding;
      document.removeEventListener('keydown', key);
    };
  }, [request]);
  const close = () => {
    setRequest(null);
    setForm(null);
    setQr('');
    requestAnimationFrame(() => opener.current?.focus?.());
  };
  const update = (key, value) => setForm((f) => ({ ...f, [key]: value }));
  const toExpiry = () =>
    form.days === 'custom'
      ? new Date(`${form.customDate}T23:59:59`).getTime()
      : Date.now() + Number(form.days) * 86400000;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(form.url);
      emitToast(t('Link copied'));
    } catch {
      panel.current?.querySelector('.share-link')?.select();
      emitToast(t('Select and copy the share link'));
    }
  };
  const makeQr = async () => {
    try {
      const QR = await import('qrcode');
      setQr(
        await QR.default.toDataURL(form.url, { width: 220, margin: 1, color: { dark: '#111111', light: '#ffffff' } }),
      );
    } catch {
      emitToast(t('Could not generate QR code'));
    }
  };
  const save = async (e) => {
    e?.preventDefault();
    if (!form) return;
    setBusy(true);
    setError('');
    try {
      const s = loadSession();
      if (!s?.token) throw new Error(t('Sign in to create a share'));
      const url = `${baseUrl(s)}/api/shares${form.share ? `/${encodeURIComponent(form.share.id)}` : ''}`;
      const body = {
        expiresAt: toExpiry(),
        allowDownload: form.allowDownload,
        allowOriginal: form.allowOriginal,
        description: form.description || null,
        maxPlays: form.maxPlays === '' ? null : Number(form.maxPlays),
      };
      if (form.password) body.password = form.password;
      if (!form.share) {
        body.resourceType = request.kind;
        body.resourceId = request.id;
      }
      const r = await fetch(url, {
        method: form.share ? 'PATCH' : 'POST',
        headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || t('Could not save share'));
      const shareUrl = data.url?.startsWith('http') ? data.url : `${baseUrl(s)}${data.url || ''}`;
      update('share', data);
      update('url', shareUrl);
      window.dispatchEvent(new CustomEvent('slopify:shares-changed'));
      emitToast(form.share ? t('Share saved') : t('Share created'));
    } catch (e2) {
      setError(e2.message || t('Could not save share'));
    } finally {
      setBusy(false);
    }
  };
  if (!request || !form) return null;
  const item = request.share;
  const kind = item?.resourceType || request.kind;
  const summaryDate = form.days === 'custom' ? new Date(`${form.customDate}T23:59:59`) : new Date(toExpiry());
  const remaining =
    form.days === 'custom' ? Math.ceil((summaryDate.getTime() - Date.now()) / 86400000) : Number(form.days);
  return (
    <div
      className="share-dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <section className="share-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId.current} ref={panel}>
        <header className="share-dialog-head">
          <div>
            <h2 id={titleId.current}>{item ? t('Edit shared link') : t('Share music')}</h2>
            <p>{t('Create a private link anyone can open.')}</p>
          </div>
          <button type="button" className="share-close" aria-label={t('Close')} onClick={close}>
            ×
          </button>
        </header>
        <form onSubmit={save}>
          <div className="share-item-head">
            <img
              src={
                request.artwork ||
                item?.itemArtwork ||
                `${baseUrl(loadSession())}/api/image/${encodeURIComponent(request.id || item?.resourceId || '')}?size=160`
              }
              alt=""
              onError={(e) => {
                e.currentTarget.style.visibility = 'hidden';
              }}
            />
            <div>
              <b title={request.title || item?.itemTitle}>
                {request.title || item?.itemTitle || t('Item no longer available')}
              </b>
              <span>
                {kind === 'track'
                  ? `${request.by || item?.itemSubtitle || ''} · ${t('Track')}`
                  : kind === 'album'
                    ? `${request.by || item?.itemSubtitle || ''} · ${t('Album')}`
                    : t('Playlist')}
              </span>
            </div>
          </div>
          {!item && (
            <p className="share-default-hint">
              {t('Using your sharing defaults')}{' '}
              <button
                type="button"
                onClick={() =>
                  setForm((f) => ({
                    ...f,
                    days: userDefaults.expiryDays,
                    customDate: dateValue(userDefaults.expiryDays),
                    allowDownload: userDefaults.allowDownload,
                    allowOriginal: userDefaults.allowOriginal,
                    maxPlays: userDefaults.maxPlays ?? '',
                  }))
                }
              >
                {t('Reset')}
              </button>
            </p>
          )}
          <div className="share-field">
            <label htmlFor="share-expiry">{t('Link expires')}</label>
            <select id="share-expiry" value={form.days} onChange={(e) => update('days', e.target.value)}>
              <option value="1">{t('1 day')}</option>
              <option value="7">{t('7 days')}</option>
              <option value="30">{t('30 days')}</option>
              <option value="90">{t('90 days')}</option>
              <option value="custom">{t('Custom date')}</option>
            </select>
            {form.days === 'custom' && (
              <input
                aria-label={t('Custom expiry date')}
                type="date"
                value={form.customDate}
                onChange={(e) => update('customDate', e.target.value)}
              />
            )}
          </div>
          <p className="share-expiry-summary">
            {t('Expires on {date} (in {days} days)', { date: summaryDate.toLocaleDateString(), days: remaining })}
          </p>
          <label className="share-check">
            <input
              type="checkbox"
              checked={form.allowDownload}
              onChange={(e) => update('allowDownload', e.target.checked)}
            />
            {t('Allow downloads')}
          </label>
          <label className="share-check">
            <input
              type="checkbox"
              checked={form.allowOriginal}
              onChange={(e) => update('allowOriginal', e.target.checked)}
            />
            {t('Allow original quality')}
          </label>
          <details className="share-advanced">
            <summary>{t('Advanced')}</summary>
            <div className="share-field">
              <label htmlFor="share-password">{t('Password (optional)')}</label>
              <input
                id="share-password"
                type="password"
                autoComplete="new-password"
                value={form.password}
                onChange={(e) => update('password', e.target.value)}
                placeholder={form.share?.hasPassword ? t('Leave blank to keep current password') : ''}
              />
            </div>
            <div className="share-field">
              <label htmlFor="share-plays">{t('Play limit (optional)')}</label>
              <input
                id="share-plays"
                type="number"
                min="1"
                value={form.maxPlays}
                onChange={(e) => update('maxPlays', e.target.value)}
                placeholder={t('Unlimited')}
              />
            </div>
          </details>
          {error && (
            <p className="share-error" role="alert">
              {error}
            </p>
          )}
          <div className="share-dialog-actions">
            <button className="primary" disabled={busy}>
              {busy ? t('Saving…') : item ? t('Save changes') : t('Create link')}
            </button>
            <button type="button" className="btn-secondary" onClick={close}>
              {t('Close')}
            </button>
          </div>
        </form>
        {form.url && (
          <div className="share-generated">
            <label htmlFor="share-url">{t('Share link')}</label>
            <div>
              <input
                id="share-url"
                className="share-link"
                readOnly
                value={form.url}
                onFocus={(e) => e.currentTarget.select()}
              />
              <button className="primary" type="button" onClick={copy}>
                {t('Copy')}
              </button>
              <button type="button" className="btn-secondary" onClick={makeQr}>
                {t('QR')}
              </button>
            </div>
            {qr && <img className="share-qr" src={qr} alt={t('QR code for share link')} />}
            {item && (
              <p className="share-stats">
                {t('{views} views · {plays} plays', { views: item.viewCount || 0, plays: item.playCount || 0 })}
              </p>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
