import React, { useEffect, useMemo, useState } from 'react';
import { loadSession } from '../api/slopify.js';
import { t } from '../i18n.js';
import '../styles/share.css';

const root = (s) => String(s?.baseUrl || window.location.origin).replace(/\/+$/, '');
const toast = (message) => window.dispatchEvent(new CustomEvent('slopify:toast', { detail: message }));
const relative = (ts) => {
  const days = Math.ceil((ts - Date.now()) / 86400000);
  return days <= 0 ? t('Expired') : days === 1 ? t('in 1 day') : t('in {n} days', { n: days });
};

function Confirm({ item, action, onCancel, onConfirm, busy }) {
  useEffect(() => {
    const previous = document.activeElement;
    const old = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const panel = document.querySelector('.share-confirm');
    panel?.querySelector('button')?.focus();
    const key = (e) => {
      if (e.key === 'Escape') onCancel();
      if (e.key === 'Tab' && panel) {
        const list = [...panel.querySelectorAll('button')];
        const first = list[0],
          last = list[list.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', key);
    return () => {
      document.body.style.overflow = old;
      document.removeEventListener('keydown', key);
      previous?.focus?.();
    };
  }, []);
  return (
    <div className="share-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <section
        className="share-dialog share-confirm"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="share-confirm-title"
      >
        <h2 id="share-confirm-title">{action === 'delete' ? t('Delete shared link?') : t('Revoke shared link?')}</h2>
        <p>
          {t('{action} the link for “{name}”?', {
            action: action === 'delete' ? t('Delete') : t('Revoke'),
            name: item.itemTitle || t('Item no longer available'),
          })}
        </p>
        <p>
          {action === 'delete'
            ? t('This permanently deletes the share entry.')
            : t('Anyone using this link will no longer be able to open it.')}
        </p>
        <div className="share-dialog-actions">
          <button className="primary danger" disabled={busy} onClick={onConfirm}>
            {busy ? t('Working…') : action === 'delete' ? t('Delete link') : t('Revoke link')}
          </button>
          <button className="btn-secondary" onClick={onCancel}>
            {t('Cancel')}
          </button>
        </div>
      </section>
    </div>
  );
}

export default function ShareManagement({ admin = false }) {
  const [items, setItems] = useState([]),
    [error, setError] = useState(''),
    [loading, setLoading] = useState(true),
    [confirm, setConfirm] = useState(null),
    [busy, setBusy] = useState(false);
  const [search, setSearch] = useState(''),
    [type, setType] = useState(''),
    [status, setStatus] = useState(''),
    [ownerFilter, setOwnerFilter] = useState(''),
    [sort, setSort] = useState('createdAt'),
    [page, setPage] = useState(0);
  const load = async () => {
    const s = loadSession();
    if (!s?.token) {
      setLoading(false);
      return;
    }
    const r = await fetch(`${root(s)}/api/${admin ? 'admin/shares' : 'shares'}`, {
      headers: { Authorization: `Bearer ${s.token}` },
    });
    if (!r.ok) {
      setError(t('Could not load shares'));
      setLoading(false);
      return;
    }
    const rows = (await r.json()).items || [];
    setItems(
      rows.map((item) => ({
        ...item,
        url: item.url?.startsWith('http') ? item.url : `${root(s)}${item.url || ''}`,
        itemArtwork: item.itemArtwork ? `${root(s)}${item.itemArtwork}` : '',
      })),
    );
    setError('');
    setLoading(false);
  };
  useEffect(() => {
    load().catch(() => {
      setError(t('Could not load shares'));
      setLoading(false);
    });
    const changed = () => load().catch(() => {});
    window.addEventListener('slopify:shares-changed', changed);
    return () => window.removeEventListener('slopify:shares-changed', changed);
  }, [admin]);
  const mutate = async () => {
    if (!confirm) return;
    setBusy(true);
    try {
      const s = loadSession(),
        method = confirm.action === 'delete' ? 'DELETE' : 'PATCH',
        body = confirm.action === 'revoke' ? JSON.stringify({ revoked: true }) : undefined;
      const r = await fetch(`${root(s)}/api/shares/${encodeURIComponent(confirm.item.id)}`, {
        method,
        headers: { Authorization: `Bearer ${s.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body } : {}),
      });
      if (!r.ok) throw new Error(t('Could not update share'));
      await load();
      setConfirm(null);
      toast(confirm.action === 'delete' ? t('Share deleted') : t('Share revoked'));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const filtered = useMemo(
    () =>
      items
        .filter((s) => {
          const q = search.toLocaleLowerCase();
          const found = !q || `${s.itemTitle} ${s.itemSubtitle} ${s.owner || ''}`.toLocaleLowerCase().includes(q);
          const state = s.revokedAt
            ? 'revoked'
            : s.expiresAt <= Date.now()
              ? 'expired'
              : s.expiresAt - Date.now() <= 7 * 86400000
                ? 'soon'
                : s.hasPassword
                  ? 'password'
                  : 'active';
          return (
            found &&
            (!type || type === s.resourceType) &&
            (!status || status === state) &&
            (!ownerFilter || ownerFilter === s.owner)
          );
        })
        .sort((a, b) =>
          sort === 'itemTitle'
            ? String(a.itemTitle).localeCompare(String(b.itemTitle))
            : sort === 'expiresAt'
              ? a.expiresAt - b.expiresAt
              : sort === 'views'
                ? (b.viewCount || 0) - (a.viewCount || 0)
                : b.createdAt - a.createdAt,
        ),
    [items, search, type, status, ownerFilter, sort],
  );
  const pageSize = 25,
    pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  useEffect(() => setPage((p) => Math.min(p, pageCount - 1)), [pageCount]);
  const copyLink = async (item) => {
    try {
      await navigator.clipboard.writeText(item.url);
      toast(t('Link copied'));
    } catch {
      window.dispatchEvent(new CustomEvent('slopify:share-request', { detail: { share: item } }));
      toast(t('Copy is unavailable here. The link is shown in share details.'));
    }
  };
  return (
    <section className="settings-section share-management">
      <h2>{admin ? t('All shared links') : t('My shared links')}</h2>
      {(admin || items.length > 4) && (
        <div className="share-filters">
          <input
            aria-label={t('Search shares')}
            placeholder={t('Search by item or user')}
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(0);
            }}
          />
          {admin && (
            <>
              <select
                aria-label={t('Filter by user')}
                value={ownerFilter}
                onChange={(e) => {
                  setOwnerFilter(e.target.value);
                  setPage(0);
                }}
              >
                <option value="">{t('All users')}</option>
                {[...new Set(items.map((s) => s.owner).filter(Boolean))].sort().map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
              <select
                aria-label={t('Filter by type')}
                value={type}
                onChange={(e) => {
                  setType(e.target.value);
                  setPage(0);
                }}
              >
                <option value="">{t('All types')}</option>
                <option value="track">{t('Tracks')}</option>
                <option value="album">{t('Albums')}</option>
                <option value="playlist">{t('Playlists')}</option>
              </select>
            </>
          )}
          <select
            aria-label={t('Filter by status')}
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(0);
            }}
          >
            <option value="">{t('All statuses')}</option>
            <option value="active">{t('Active')}</option>
            <option value="soon">{t('Expiring soon')}</option>
            <option value="expired">{t('Expired')}</option>
            <option value="password">{t('Password')}</option>
            <option value="revoked">{t('Revoked')}</option>
          </select>
          {admin && (
            <select aria-label={t('Sort shares')} value={sort} onChange={(e) => setSort(e.target.value)}>
              <option value="createdAt">{t('Newest')}</option>
              <option value="itemTitle">{t('Item name')}</option>
              <option value="expiresAt">{t('Expiry')}</option>
              <option value="views">{t('Most views')}</option>
            </select>
          )}
        </div>
      )}
      {error && (
        <p className="settings-hint" role="alert">
          {error}
        </p>
      )}
      {loading && (
        <div className="share-skeletons" aria-label={t('Loading shares')}>
          {[1, 2, 3].map((n) => (
            <div key={n} />
          ))}
        </div>
      )}
      {!loading && !filtered.length && !error && (
        <p className="settings-hint">
          {items.length ? t('No shares match these filters.') : t('No shared links yet.')}
        </p>
      )}
      {!loading && !!filtered.length && (
        <>
          <div className="share-table-wrap">
            <table className="share-table">
              <thead>
                <tr>
                  <th>{t('Item')}</th>
                  {admin && <th>{t('Owner')}</th>}
                  <th>{t('Status')}</th>
                  <th>{t('Expires')}</th>
                  <th>{t('Options')}</th>
                  <th>{t('Views / plays')}</th>
                  <th>{t('Actions')}</th>
                </tr>
              </thead>
              <tbody>
                {filtered.slice(page * pageSize, (page + 1) * pageSize).map((s) => {
                  const state = s.revokedAt
                    ? 'Revoked'
                    : s.expiresAt <= Date.now()
                      ? 'Expired'
                      : s.expiresAt - Date.now() <= 7 * 86400000
                        ? 'Expiring soon'
                        : s.hasPassword
                          ? 'Password'
                          : 'Active';
                  return (
                    <tr key={s.id}>
                      <td>
                        <div className="share-item-cell">
                          <img
                            src={s.itemArtwork}
                            alt=""
                            onError={(e) => {
                              e.currentTarget.style.visibility = 'hidden';
                            }}
                          />
                          <span className="share-kind" title={s.resourceType}>
                            {s.resourceType === 'track' ? '♫' : s.resourceType === 'album' ? '▣' : '☷'}
                          </span>
                          <div>
                            <b title={s.itemAvailable ? s.itemTitle : t('Item no longer available')}>{s.itemTitle}</b>
                            <small>
                              {s.itemSubtitle || (s.itemAvailable ? t(s.resourceType) : t('Item no longer available'))}
                            </small>
                          </div>
                        </div>
                      </td>
                      {admin && (
                        <td title={s.owner || ''}>
                          <span className="share-owner">
                            <i>{(s.owner || '?').slice(0, 1).toUpperCase()}</i>
                            {s.owner || t('Unknown user')}
                          </span>
                        </td>
                      )}
                      <td>
                        <span className={`share-status ${state.toLowerCase().replaceAll(' ', '-')}`}>{t(state)}</span>
                      </td>
                      <td title={new Date(s.expiresAt).toLocaleString()}>{relative(s.expiresAt)}</td>
                      <td>
                        <span title={s.allowDownload ? t('Downloads allowed') : t('Downloads disabled')}>
                          {s.allowDownload ? '↓' : '⊘'}
                        </span>{' '}
                        <span title={s.allowOriginal ? t('Original quality allowed') : t('Original quality disabled')}>
                          {s.allowOriginal ? '◉' : '◌'}
                        </span>{' '}
                        {s.hasPassword && <span title={t('Password protected')}>🔒</span>}
                      </td>
                      <td>
                        {s.viewCount || 0} / {s.playCount || 0}
                      </td>
                      <td>
                        <div className="share-actions">
                          <button className="btn-secondary" onClick={() => copyLink(s)}>
                            {t('Copy link')}
                          </button>
                          <a className="btn-secondary" href={s.url} target="_blank" rel="noreferrer">
                            {t('Open')}
                          </a>
                          <details className="share-more">
                            <summary aria-label={t('More actions')}>⋯</summary>
                            <div>
                              <button
                                onClick={() =>
                                  window.dispatchEvent(
                                    new CustomEvent('slopify:share-request', { detail: { share: s } }),
                                  )
                                }
                              >
                                {t('Edit / QR')}
                              </button>
                              {!s.revokedAt && (
                                <button onClick={() => setConfirm({ action: 'revoke', item: s })}>{t('Revoke')}</button>
                              )}
                              <button onClick={() => setConfirm({ action: 'delete', item: s })}>{t('Delete')}</button>
                            </div>
                          </details>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="share-cards">
            {filtered.slice(page * pageSize, (page + 1) * pageSize).map((s) => {
              const state = s.revokedAt
                ? 'Revoked'
                : s.expiresAt <= Date.now()
                  ? 'Expired'
                  : s.expiresAt - Date.now() <= 7 * 86400000
                    ? 'Expiring soon'
                    : s.hasPassword
                      ? 'Password'
                      : 'Active';
              return <article className="share-card" key={s.id}>
                <div className="share-item-cell">
                  <img
                    src={s.itemArtwork}
                    alt=""
                    onError={(e) => {
                      e.currentTarget.style.visibility = 'hidden';
                    }}
                  />
                  <span className="share-kind" title={s.resourceType}>
                    {s.resourceType === 'track' ? '♫' : s.resourceType === 'album' ? '▣' : '☷'}
                  </span>
                  <div>
                    <b title={s.itemAvailable ? s.itemTitle : t('Item no longer available')}>{s.itemTitle}</b>
                    <small>{s.itemSubtitle || (s.itemAvailable ? t(s.resourceType) : t('Item no longer available'))}</small>
                  </div>
                </div>
                {admin && <div className="share-card-owner"><span className="share-owner"><i>{(s.owner || '?').slice(0, 1).toUpperCase()}</i>{s.owner || t('Unknown user')}</span></div>}
                <div className="share-card-meta">
                  <span className={`share-status ${state.toLowerCase().replaceAll(' ', '-')}`}>{t(state)}</span>
                  <span title={new Date(s.expiresAt).toLocaleString()}>{state === 'Expired' ? t('Expired') : t('Expires {date}', { date: relative(s.expiresAt) })}</span>
                  <span title={s.allowDownload ? t('Downloads allowed') : t('Downloads disabled')}>{s.allowDownload ? '↓' : '⊘'} {s.allowOriginal ? '◉' : '◌'} {s.hasPassword ? '🔒' : ''}</span>
                  <span>
                    {t('{views} views · {plays} plays', { views: s.viewCount || 0, plays: s.playCount || 0 })}
                  </span>
                </div>
                <div className="share-actions">
                  <button className="btn-secondary" onClick={() => copyLink(s)}>
                    {t('Copy link')}
                  </button>
                  <a className="btn-secondary" href={s.url} target="_blank" rel="noreferrer">
                    {t('Open')}
                  </a>
                  <button
                    className="btn-secondary"
                    onClick={() =>
                      window.dispatchEvent(new CustomEvent('slopify:share-request', { detail: { share: s } }))
                    }
                  >
                    {t('Edit')}
                  </button>
                  {!s.revokedAt && <button className="btn-secondary" onClick={() => setConfirm({ action: 'revoke', item: s })}>{t('Revoke')}</button>}
                  <button className="btn-secondary" onClick={() => setConfirm({ action: 'delete', item: s })}>
                    {t('Delete')}
                  </button>
                </div>
              </article>;
            })}
          </div>
          <div className="share-pagination">
            <span>{t('{count} shares', { count: filtered.length })}</span>
            <button className="btn-secondary" disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>
              {t('Previous')}
            </button>
            <span>
              {page + 1} / {pageCount}
            </span>
            <button
              className="btn-secondary"
              disabled={page + 1 >= pageCount}
              onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
            >
              {t('Next')}
            </button>
          </div>
        </>
      )}
      {confirm && (
        <Confirm
          item={confirm.item}
          action={confirm.action}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={mutate}
        />
      )}
    </section>
  );
}
