import React, { useEffect, useRef, useState } from 'react';
import { useOffset } from '../api/offsets.js';
import { ArtistLinks, PlayGlyph, trackTitle } from './TrackRow.jsx';
import ContextMenu from './ContextMenu.jsx';
import { isLiked } from '../api/likes.js';
import { useOfflineMode } from '../offline/net.js';
import { syncLyrics, useLyricJob, jobLabel } from '../api/lyricsync.js';
import { t } from '../i18n.js';

// This song's lyrics being synced: what stage it is at.
function SyncBanner({ job }) {
  return (
    <p className="lyrics-syncing" role="status" aria-live="polite">
      <span className="lyricsync-spin" aria-hidden="true" />
      <span><b>{t('Syncing these lyrics')}</b> · {jobLabel(job)}</span>
    </p>
  );
}
import { usePhone, usePlayingFrom, slideOut } from './Player.jsx';

const Close = () => (
  <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor">
    <path d="M2.47 2.47a.75.75 0 0 1 1.06 0L8 6.94l4.47-4.47a.75.75 0 1 1 1.06 1.06L9.06 8l4.47 4.47a.75.75 0 1 1-1.06 1.06L8 9.06l-4.47 4.47a.75.75 0 0 1-1.06-1.06L6.94 8 2.47 3.53a.75.75 0 0 1 0-1.06z" />
  </svg>
);

// Phone: the queue page closes with a chevron-down, like Spotify's.
const ChevronDown = () => (
  <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor">
    <path d="M2.793 8.043a1 1 0 0 1 1.414 0L12 15.836l7.793-7.793a1 1 0 1 1 1.414 1.414L12 18.664 2.793 9.457a1 1 0 0 1 0-1.414z" />
  </svg>
);
const Handle = () => (
  <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true">
    <path d="M3 8.25h18v1.5H3v-1.5zm0 6h18v1.5H3v-1.5z" />
  </svg>
);

function secs(ticks) {
  return ticks ? ticks / 10_000_000 : 0;
}

function QueueRow({ track, jf, active, onPlay, onSwipeAction, onOpenArtist, onOpenAlbum, menuItems, draggable, onDragStart, onDragOver, onDrop, onDragEnd, over, dragging, pos, onHandleDown, phone = false, lift = null }) {
  const [menu, setMenu] = useState(null);
  const art = jf.imageUrl(track.Id || track.AlbumId, { maxHeight: 80 });
  const artists = track.ArtistItems?.length ? track.ArtistItems : (track.Artists || []).map((n) => ({ Name: n }));
  // A long-press opens the sheet while the finger is still down; the release
  // then synthesizes a mousedown that would count as an outside tap and close
  // it at once, so closes in the first half second are ignored.
  const openedAt = useRef(0);
  const swipe = useRef(null), rowRef = useRef(null), blockClick = useRef(false);
  const swipeStart = (e) => { if (!phone || e.pointerType !== 'touch' || e.clientX < 20 || e.target.closest?.('.qrow-handle,.qrow-more,.ctxmenu')) return; swipe.current = { x: e.clientX, y: e.clientY, at: performance.now(), axis: null }; };
  const swipeMove = (e) => { const s = swipe.current, row = rowRef.current; if (!s || !row) return; const dx = e.clientX - s.x, dy = e.clientY - s.y; if (!s.axis && Math.max(Math.abs(dx), Math.abs(dy)) > 8) s.axis = Math.abs(dx) > Math.abs(dy) * 1.25 ? 'x' : 'y'; if (s.axis !== 'x') { if (s.axis === 'y') swipe.current = null; return; } try { row.setPointerCapture(e.pointerId); } catch {} row.style.setProperty('--swipe-x', `${Math.max(-row.clientWidth * .55, Math.min(row.clientWidth * .55, dx))}px`); row.dataset.swipeAction = dx < 0 ? 'remove' : 'play-next'; row.dataset.swiping = 'true'; };
  const swipeEnd = (e) => { const s = swipe.current, row = rowRef.current; swipe.current = null; if (!s || !row || s.axis !== 'x') return; const dx = e.clientX - s.x; const action = dx < 0 ? 'remove' : 'play_next'; const commit = Math.abs(dx) >= row.clientWidth * .42; row.dataset.swiping = 'false'; delete row.dataset.swipeAction; row.style.removeProperty('--swipe-x'); if (commit) { blockClick.current = true; setTimeout(() => { blockClick.current = false; }, 350); if (navigator.vibrate) navigator.vibrate(12); onSwipeAction?.(action, track); } };
  const closeMenu = () => { if (Date.now() - openedAt.current < 500) return; slideOut('.ctxmenu-fixed', () => setMenu(null)); };
  const openMenu = (at) => { openedAt.current = Date.now(); setMenu(at); };
  const header = { image: art, title: track.Name, sub: artists.map((a) => a.Name).join(', ') || track.AlbumArtist || '' };
  // Phone drag: the lifted row follows the finger, the rows it passes shift out of its way.
  const liftStyle = lift ? (lift.dragging ? { transform: `translateY(${lift.dy}px)` } : lift.shift ? { transform: `translateY(${lift.shift}px)` } : undefined) : undefined;
  return (
    <div
      ref={rowRef}
      className={`qrow ${active ? 'active' : ''} ${over && !phone ? 'dropbefore' : ''} ${dragging && !phone ? 'dragging' : ''} ${lift?.dragging ? 'lifted' : ''} ${lift && !lift.dragging ? 'shifting' : ''}`}
      data-pos={pos}
      style={liftStyle}
      draggable={draggable}
      onDragStart={onDragStart} onDragOver={onDragOver} onDrop={onDrop} onDragEnd={onDragEnd}
      onContextMenu={menuItems ? (e) => { e.preventDefault(); openMenu({ x: e.clientX, y: e.clientY }); } : undefined}
      onDoubleClick={phone ? undefined : onPlay}
      tabIndex={0}
      role="group"
      aria-label={track.Name}
      onKeyDown={(e) => { if (e.key === 'Enter' && !e.target.closest?.('button,[role="button"]')) { e.preventDefault(); onPlay?.(); } }}
      onClick={(e) => {
        if (!phone || blockClick.current || e.target.closest?.('.qrow-handle,.qrow-more,.ctxmenu')) return;
        const now = performance.now(), previous = rowRef.current?._lastTapAt || 0;
        rowRef.current._lastTapAt = now;
        if (now - previous < 320) { rowRef.current._lastTapAt = 0; onPlay?.(); }
      }}
      onPointerDown={swipeStart} onPointerMove={swipeMove} onPointerUp={swipeEnd} onPointerCancel={swipeEnd}
      onClickCapture={(e) => { if (blockClick.current) { e.preventDefault(); e.stopPropagation(); } }}
    >
      {phone && <><span className="qrow-swipe-reveal qrow-swipe-remove" aria-hidden="true"><b>×</b><small>{t('Remove')}</small></span><span className="qrow-swipe-reveal qrow-swipe-next" aria-hidden="true"><b>▶</b><small>{t('Play next')}</small></span></>}
      <button className="qrow-art" onClick={phone ? undefined : onPlay} title={t('Play')}>
        {art ? <img src={art} alt="" loading="lazy" draggable={false} /> : <div className="ph" />}
        <span className="qrow-play"><PlayGlyph size={14} /></span>
      </button>
      <span className="qrow-text">
        <span className="qrow-title" role={phone ? undefined : 'button'} onClick={phone ? undefined : () => track.AlbumId && onOpenAlbum?.(track.AlbumId)}>{track._rec && <svg className="qrow-rec" viewBox="0 0 16 16" width="12" height="12" aria-label={t('Smart shuffle')}><path fill="currentColor" d="M8 0l1.6 4.8L14.4 6.4 9.6 8 8 12.8 6.4 8 1.6 6.4l4.8-1.6zM13 10l.8 2.2L16 13l-2.2.8L13 16l-.8-2.2L10 13l2.2-.8z" /></svg>}{track.Name}</span>
        <span className="qrow-sub"><ArtistLinks artists={artists} fallback={track.AlbumArtist || ''} onOpen={phone ? undefined : onOpenArtist} className="rowlink" /></span>
      </span>
      {/* Phone rows open their sheet on a long-press (Spotify); the ⋯ is desktop only. */}
      {menuItems && !phone && (
        <button className="qrow-more" onClick={(e) => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); openMenu({ x: r.right, y: r.bottom + 4, fromButton: true }); }} title={t('More options')}>
          <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor"><path d="M3 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zm6.5 0a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zM16 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z" /></svg>
        </button>
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} anchorRight={Boolean(menu.fromButton)} items={menuItems} onClose={closeMenu} header={phone ? header : null} />}
      {/* Phone: Spotify's drag handle at the right; HTML5 drag does not fire on touch. */}
      {onHandleDown && (
        <span className="qrow-handle" onPointerDown={onHandleDown} title={t('Drag to reorder')} aria-label={t('Drag to reorder')}><Handle /></span>
      )}
    </div>
  );
}

/** Now Playing view: cover, track, then stacked section cards. */
function NowPlaying({ player, jf, onOpenArtist, onOpenAlbum, onShowQueue }) {
  const { current, nowPlaying, queue, index } = player;
  const art = nowPlaying?.artId ? jf.imageUrl(nowPlaying.artId, { maxHeight: 640 }) : null;
  const upNext = index >= 0 ? queue[index + 1] : null;

  return (
    <>
      {art ? <img className="npv-art" src={art} alt="" /> : <div className="npv-art" />}

      <div className="npv-track">
        <div style={{ minWidth: 0 }}>
          <div
            className="npv-title"
            role={nowPlaying?.albumId ? 'button' : undefined}
            onClick={() => nowPlaying?.albumId && onOpenAlbum(nowPlaying.albumId)}
            style={{ cursor: nowPlaying?.albumId ? 'pointer' : 'default' }}
          >
            {nowPlaying?.title || t('Nothing playing')}
          </div>
          <div className="npv-artist" style={{ cursor: 'default' }}>
            {nowPlaying?.artists?.length
              ? <ArtistLinks artists={nowPlaying.artists} onOpen={onOpenArtist} className="npv-artist-link" />
              : nowPlaying?.artistId
                ? <button className="npv-artist-link" onClick={() => onOpenArtist(nowPlaying.artistId)}>{nowPlaying.artist}</button>
                : nowPlaying?.artist}
          </div>
        </div>
      </div>

      <section className="section">
        <div className="section-head"><h2>{t('About the artist')}</h2></div>
        <p className="placeholder-note">
          {t('Artist images, monthly listeners and bios need a metadata provider. Not wired up yet.')}
        </p>
      </section>

      <section className="section">
        <div className="section-head"><h2>{t('Credits')}</h2></div>
        <p className="placeholder-note">
          {t('Performer and writer credits come from MusicBrainz. They will fill in as the retag completes.')}
        </p>
      </section>

      <section className="section">
        <div className="section-head">
          <h2>{t('Next in queue')}</h2>
          <button onClick={onShowQueue}>{t('Open queue')}</button>
        </div>
        {upNext ? (
          <QueueRow track={upNext} jf={jf} onPlay={() => player.skipTo(index + 1)} />
        ) : (
          <p className="placeholder-note" style={{ margin: 0 }}>
            {current ? t('Nothing queued after this track.') : t('Your queue is empty.')}
          </p>
        )}
      </section>
    </>
  );
}

/** Queue: Now playing / Next in queue, matching Spotify's sectioning. */
function Queue({ player, jf, onOpenArtist, onOpenAlbum, onLike, onAddTo, playlists = [] }) {
  // `queue`/`index` are the SESSION's (the active player's, mirrored) so the
  // panel is the same on every client; every edit routes to whoever is playing.
  const { queue, index, contextId } = player;
  const current = index >= 0 ? queue[index] || null : null;
  const upcoming = index >= 0 ? queue.slice(index + 1) : queue;
  const base = index >= 0 ? index + 1 : 0;
  // Keep the visual order identical to the playback order. Add-to-queue
  // entries can be at the end, after context tracks, so render contiguous
  // groups instead of assuming they form one prefix.
  const segments = [];
  upcoming.forEach((track, i) => {
    const queued = Boolean(track?._queued), last = segments[segments.length - 1];
    if (!last || last.queued !== queued) segments.push({ queued, items: [] });
    segments[segments.length - 1].items.push({ track, pos: base + i });
  });
  const from = usePlayingFrom(player, jf);
  const ctxName = contextId ? from.name : null;
  const [drag, setDrag] = useState(null); // absolute queue index being dragged
  const [over, setOver] = useState(null);
  const [dy, setDy] = useState(0); // phone: how far the lifted row has moved
  const phone = usePhone();
  const removeWithUndo = (track, pos) => {
    player.removeEntry(track._entryId);
    window.dispatchEvent(new CustomEvent('slopify:toast', { detail: { text: t('Removed {title}').replace('{title}', trackTitle(track)), action: { label: t('Undo'), onClick: () => player.restoreQueueEntry(track, pos) }, ms: 5000 } }));
  };
  // Phone reorder: the handle captures the pointer; the lifted row follows the
  // finger, the rows it passes shift aside, release moves the track.
  const handleDown = (pos) => (e) => {
    e.preventDefault();
    const el = e.currentTarget; let target = pos; const y0 = e.clientY; let raf = 0, lastY = y0;
    try { el.setPointerCapture(e.pointerId); } catch {}
    const rowH = el.closest('.qrow')?.getBoundingClientRect().height || 64;
    setDrag(pos); setOver(pos); setDy(0);
    const move = (ev) => {
      lastY = ev.clientY;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const d = lastY - y0;
        setDy(d);
        // Target = the slot the row's centre is over, one row per rowH of travel.
        const p = pos + Math.round(d / rowH);
        const min = index >= 0 ? index + 1 : 0, max = queue.length - 1;
        const clamped = Math.max(min, Math.min(max, p));
        if (clamped !== target) { target = clamped; setOver(clamped); }
      });
    };
    const up = () => {
      el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up);
      if (raf) cancelAnimationFrame(raf);
      if (target !== pos) player.moveInQueue(pos, target);
      setDrag(null); setOver(null); setDy(0);
    };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  };
  // Per-row lift state for the phone drag: the dragged row carries dy, rows
  // between it and the target slot shift one row the other way.
  const liftFor = (pos) => {
    if (!phone || drag == null) return null;
    if (pos === drag) return { dragging: true, dy };
    const rowH = 64;
    if (over != null && over > drag && pos > drag && pos <= over) return { shift: -rowH };
    if (over != null && over < drag && pos < drag && pos >= over) return { shift: rowH };
    return { shift: 0 };
  };

  if (!queue.length) {
    return (
      <div style={{ padding: '32px 0', textAlign: 'center' }}>
        <h2 style={{ fontSize: 16, fontWeight: 700, margin: '0 0 8px' }}>{t('Add to your queue')}</h2>
        <p className="qrow-sub" style={{ margin: 0 }}>{t('Play an album or playlist, or use “Add to queue” on any song.')}</p>
      </div>
    );
  }
  const items = (tr, pos) => [
    { key: 'play-next', label: t('Play next'), onClick: () => { if (pos === index + 1) return; player.moveToNext(tr._entryId); window.dispatchEvent(new CustomEvent('slopify:toast', { detail: { text: t('Playing next: {title}').replace('{title}', trackTitle(tr)), action: { label: t('Undo'), onClick: () => player.moveEntryTo(tr._entryId, pos, tr._origin) }, ms: 5000 } })); } },
    { key: 'play-now', label: t('Play now'), onClick: () => player.playEntry(tr._entryId) },
    { key: 'add-queue', label: t('Add to queue'), onClick: () => { const ids = player.addToQueue([tr]); window.dispatchEvent(new CustomEvent('slopify:toast', { detail: { text: t('Added to queue: {title}', { title: tr.Name }), action: { label: t('Undo'), onClick: () => player.removeQueueEntries(ids) }, ms: 5000 } })); } },
    { key: 'remove', label: t('Remove from queue'), onClick: () => removeWithUndo(tr, pos) },
    { label: isLiked(tr.Id) ? t('Remove from Liked Songs') : t('Add to Liked Songs'), onClick: () => onLike?.(tr, !isLiked(tr.Id)) },
    playlists.length ? { label: t('Add to playlist'), sub: playlists.map((p) => ({ key: p.Id, label: p.Name, onClick: () => onAddTo?.(p, tr) })) } : null,
    { sep: true },
    tr.ArtistItems?.[0]?.Id ? { label: t('Go to artist'), onClick: () => onOpenArtist?.(tr.ArtistItems[0].Id) } : null,
    tr.AlbumId ? { label: t('Go to album'), onClick: () => onOpenAlbum?.(tr.AlbumId) } : null,
  ];
  const row = (track, pos, key) => (
    <QueueRow key={key} track={track} jf={jf} onPlay={() => player.playEntry(track._entryId)} onSwipeAction={(action, item) => { if (action === 'remove') removeWithUndo(item, pos); else if (pos !== index + 1) { player.moveToNext(item._entryId); window.dispatchEvent(new CustomEvent('slopify:toast', { detail: { text: t('Playing next: {title}').replace('{title}', trackTitle(item)), action: { label: t('Undo'), onClick: () => player.moveEntryTo(item._entryId, pos, item._origin) }, ms: 5000 } })); } }} onOpenArtist={onOpenArtist} onOpenAlbum={onOpenAlbum}
      menuItems={items(track, pos)} draggable={!phone} pos={pos} onHandleDown={phone ? handleDown(pos) : undefined} phone={phone} lift={liftFor(pos)}
      onDragStart={() => setDrag(pos)} onDragOver={(e) => { e.preventDefault(); setOver(pos); }}
      onDrop={(e) => { e.preventDefault(); if (drag != null && drag !== pos) player.moveInQueue(drag, pos); setDrag(null); setOver(null); }}
      onDragEnd={() => { setDrag(null); setOver(null); }} over={over === pos && drag != null && drag !== pos} dragging={drag === pos} />
  );
  return (
    <>
      {current && (
        <section>
          <div className="section-head" style={{ marginBottom: 8 }}><h2>{t('Now playing')}</h2></div>
          <QueueRow track={current} jf={jf} active onSwipeAction={(action, item) => { if (action === 'remove') removeWithUndo(item, index); }} onPlay={() => player.playEntry(current._entryId)} onOpenArtist={onOpenArtist} onOpenAlbum={onOpenAlbum}
            menuItems={items(current, index).filter((x) => x && !['remove', 'play-next', 'play-now'].includes(x.key))} phone={phone} />
        </section>
      )}
      {segments.map((segment, s) => (
        <section key={`${segment.queued ? 'queue' : 'context'}-${s}`}>
          <div className="section-head" style={{ marginBottom: 8 }}>
            <h2>{segment.queued ? t('Next in queue') : (ctxName ? t('Next from: {name}', { name: ctxName }) : t('Next up'))}</h2>
            {segment.queued
              ? <button className="linkish" onClick={() => player.clearQueued()}>{t('Clear queue')}</button>
              : !phone && <span className="qrow-sub">{segment.items.length}</span>}
          </div>
          {segment.items.slice(0, 80).map(({ track, pos }) => row(track, pos, `q-${track._entryId || track.Id}-${pos}`))}
        </section>
      ))}
      {!segments.length && <p className="qrow-sub" style={{ padding: '12px 0' }}>{t('End of the queue.')}</p>}
    </>
  );
}

// Phone lyrics never show empty lines (Spotify): blanks are dropped, and a
// synced gap becomes a "♪" line so an instrumental break still has something
// to follow. A gap counts when it is over 5s AND well over the song's usual
// line spacing (2.5x the median), so slow songs do not fill up with notes.
const GAP = 5;
function phoneLines(lines) {
  if (!Array.isArray(lines)) return lines;
  const kept = lines.filter((l) => l && String(l.text || '').trim());
  const synced = kept.some((l) => l.start != null);
  if (!synced) return kept;
  const spacings = kept.slice(1).map((l, i) => l.start - kept[i].start).filter((d) => Number.isFinite(d) && d > 0).sort((a, b) => a - b);
  const median = spacings.length ? spacings[Math.floor(spacings.length / 2)] : GAP;
  const threshold = Math.max(GAP, 2.5 * median);
  const out = [];
  if (kept.length && kept[0].start > threshold) out.push({ text: '♪', start: 0, gap: true });
  kept.forEach((l, i) => {
    out.push(l);
    const next = kept[i + 1];
    if (next && l.start != null && next.start != null && next.start - l.start > threshold) out.push({ text: '♪', start: l.start + Math.min(5, (next.start - l.start) / 2), gap: true });
  });
  return out;
}

/**
 * Lyrics. Sung lines dim to 50%, the active line takes full colour, upcoming
 * lines stay full opacity -- Spotify's actual treatment, which is the opposite
 * of what most clones do.
 */
export function Lyrics({ player, jf }) {
  const offline = useOfflineMode();
  const { position } = player;
  // Follow the session-wide track, not just this client's own queue item, so
  // lyrics load and stay in sync even when we are mirroring another device
  // (where `current` is null but nowPlayingId still points at the song).
  const trackId = player.nowPlayingId;
  const job = useLyricJob(trackId);
  const askSync = () => syncLyrics(jf, { Id: trackId, Name: player.current?.Name || t('This song') });
  const [lines, setLines] = useState(null);
  const [state, setState] = useState('idle');
  const activeRef = useRef(null);
  const phone = usePhone();

  // Sync Lyrics finishing for this song: load its new lyrics.
  const [rev, setRev] = useState(0);
  useEffect(() => {
    const on = (e) => { if (e.detail === trackId) setRev((v) => v + 1); };
    window.addEventListener('slopify:lyricschanged', on);
    return () => window.removeEventListener('slopify:lyricschanged', on);
  }, [trackId]);
  useEffect(() => {
    if (!trackId) { setLines(null); setState('idle'); return; }
    let cancelled = false, timer = null;
    setState('loading');
    // A failed ask (timeout, no connection) is not "no lyrics": asked again,
    // 2 s, 4 s, 8 s later. It used to stick as "we don't have the lyrics"
    // until the song changed (a skip away and back).
    const ask = (tries) => jf.lyrics(trackId)
      .then((l) => {
        if (cancelled) return;
        setLines(phone ? phoneLines(l) : l);
        setState(l && l.length ? 'ok' : 'none');
      })
      .catch(() => { if (cancelled) return; if (tries < 3) timer = setTimeout(() => ask(tries + 1), 2000 * 2 ** tries); else setState('none'); });
    ask(0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [trackId, jf, rev]);

  // Nudge the playhead forward slightly when choosing the active line. Human
  // perception is asymmetric here: a lyric arriving a hair early reads as in
  // time, while the same error late reads as lagging.
  const LEAD_SECONDS = 0.25;
  // A speaker reports the position it is decoding; the sound leaves it its
  // measured delay later (the calibration in the full-screen visualizer).
  const speakerDelay = useOffset(player.nowPlaying?.device?.id) || 0;
  // The active line is picked from the live playhead ten times a second, not
  // from the half-second display tick: every device (and every mirror of the
  // same session, which reads the same server-stamped report) changes line at
  // the same moment.
  const [activeIndex, setActiveIndex] = useState(-1);
  const pickRef = useRef(null);
  pickRef.current = () => {
    if (!lines) return -1;
    const now = (player.positionNow ? player.positionNow() : position) - (player.playing && player.outputLag ? player.outputLag() : 0);
    const at = now - speakerDelay + LEAD_SECONDS;
    return lines.reduce((acc, l, i) => (l.start != null && at >= l.start ? i : acc), -1);
  };
  useEffect(() => {
    const tick = () => { const i = pickRef.current(); setActiveIndex((o) => (o === i ? o : i)); };
    tick();
    const t = setInterval(tick, 100);
    return () => clearInterval(t);
  }, [lines, trackId]);

  // Following stops the moment the user scrolls (wheel / touch), so reading
  // ahead is not yanked back; a Sync button brings the view back to the song.
  const [manual, setManual] = useState(false);
  const listRef = useRef(null);
  const follow = () => {
    // Scroll the lyrics' OWN container, not every scrollable ancestor:
    // scrollIntoView also nudged the app shell and slid the footer up.
    const el = activeRef.current; if (!el) return;
    const box = el.closest('.panel-body, .fs-lyrics'); if (!box) return;
    const er = el.getBoundingClientRect(), br = box.getBoundingClientRect();
    box.scrollTo({ top: box.scrollTop + (er.top - br.top) - br.height / 2 + er.height / 2, behavior: 'smooth' });
  };
  // A new song's lyrics start at the top, always (owner 11-13: also when joining mid-song).
  // Following picks up from the next line to light; the one lit as they loaded stays put.
  const toppedFor = useRef(null);
  const heldAt = useRef(null);
  useEffect(() => {
    if (toppedFor.current !== trackId) return; // the new song's top comes first
    if (heldAt.current !== null) { const h = heldAt.current; heldAt.current = null; if (activeIndex === h) return; }
    if (!manual) follow();
  }, [activeIndex]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setManual(false); }, [trackId]);
  useEffect(() => {
    if (state !== 'ok' || toppedFor.current === trackId) return;
    toppedFor.current = trackId;
    heldAt.current = activeIndex;
    const box = listRef.current?.closest('.panel-body, .fs-lyrics');
    if (box) box.scrollTop = 0;
  }, [state, trackId, lines]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const box = listRef.current?.closest('.panel-body, .fs-lyrics'); if (!box) return undefined;
    const stop = () => setManual(true);
    box.addEventListener('wheel', stop, { passive: true }); box.addEventListener('touchmove', stop, { passive: true });
    return () => { box.removeEventListener('wheel', stop); box.removeEventListener('touchmove', stop); };
  }, [state]);

  // The top fade only once there is something above to fade: the list is scrolled down, or
  // the first line is done and a later one is lit. Otherwise it dims the first line.
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const box = listRef.current?.closest('.fs-lyrics'); if (!box) return undefined;
    const on = () => setScrolled(box.scrollTop > 1);
    on();
    box.addEventListener('scroll', on, { passive: true });
    return () => box.removeEventListener('scroll', on);
  }, [state]);
  useEffect(() => {
    const box = listRef.current?.closest('.fs-lyrics'); if (!box) return undefined;
    box.classList.toggle('fade-top', scrolled || activeIndex > 0);
    return () => box.classList.remove('fade-top');
  }, [scrolled, activeIndex, state]);

  // Breadcrumb every ~2s: what the lyrics view believes.
  useEffect(() => {
    const t = setInterval(() => {
      window.conduit?.debug?.(
        `lyrics track=${trackId?.slice(0, 8) || '-'} state=${state} lines=${lines?.length ?? 0} ` +
        `pos=${position.toFixed(1)} active=${activeIndex} ` +
        `activeStart=${activeIndex >= 0 ? lines[activeIndex]?.start : '-'}`
      );
    }, 2000);
    return () => clearInterval(t);
  }, [trackId, state, lines, position, activeIndex]);

  if (state === 'loading') return <p className="placeholder-note">{t('Loading lyrics...')}</p>;
  if (state === 'idle') return <p className="placeholder-note">{t('Play something to see lyrics.')}</p>;
  if (state === 'none') {
    if (job) return <SyncBanner job={job} />;
    // Offline: lyrics come with a download; finding them needs the server.
    if (offline) return <div className="placeholder-note"><p>{t('Lyrics aren’t available offline for this song.')}</p></div>;
    return (
      <div className="placeholder-note">
        <p>{t('Looks like we don’t have the lyrics for this song.')}</p>
        <button type="button" className="lyrics-findsync" onClick={askSync}>{t('Find and sync lyrics')}</button>
      </div>
    );
  }

  const synced = lines.some((l) => l.start != null);

  return (
    <div className={`lyrics ${synced ? 'synced' : 'unsynced'}`} ref={listRef}>
      {job && <SyncBanner job={job} />}
      {!synced && !job && (
        <p className="qrow-sub lyrics-unsynced-note">
          {t('These lyrics aren’t synced to the song yet.')}
          <button type="button" className="lyrics-findsync" onClick={askSync}>{t('Sync them')}</button>
        </p>
      )}
      {lines.map((l, i) => (
        <button
          key={i}
          ref={i === activeIndex ? activeRef : null}
          className={`lyric-line ${synced && i < activeIndex ? 'sung' : ''} ${i === activeIndex ? 'now' : ''} ${l.gap ? 'gap' : ''}`}
          onClick={() => { if (l.start == null) return; player.seek(l.start); setManual(false); }}
          style={{ cursor: l.start != null ? 'pointer' : 'default' }}
        >
          {l.text || ' '}
        </button>
      ))}
      {manual && synced && (
        <button className="lyrics-sync" onClick={() => { setManual(false); follow(); }}>{t('Sync')}</button>
      )}
    </div>
  );
}

export default function RightPanel({ mode, onClose, onMode, player, jf, onOpenArtist, onOpenAlbum, onLike, onAddTo, playlists }) {
  const titles = { npv: t('Now playing'), queue: t('Queue'), lyrics: t('Lyrics') };
  const phone = usePhone();
  const from = usePlayingFrom(player, jf);
  const rootRef = useRef(null);
  const close = () => slideOut(rootRef.current, onClose);
  // Phone queue: just the list (owner 11-11). A swipe down from the header, or from the list
  // while it is scrolled to the top, closes it; the sheet follows the finger like now playing.
  useEffect(() => {
    const el = rootRef.current;
    if (!phone || mode !== 'queue' || !el) return undefined;
    let start = null;
    const down = (e) => {
      const tc = e.touches?.[0]; start = null;
      if (!tc || e.touches.length !== 1 || e.target.closest?.('.qrow-handle, .ctxmenu')) return;
      const body = el.querySelector('.panel-body');
      if (!e.target.closest?.('.panel-header') && body && body.scrollTop > 0) return;
      start = { x: tc.clientX, y: tc.clientY, at: Date.now() };
    };
    const move = (e) => {
      if (!start) return;
      if (el.querySelector('.qrow.lifted')) { start = null; el.style.transform = ''; return; }
      const tc = e.touches[0]; const dy = tc.clientY - start.y;
      if (dy > 0 && Math.abs(tc.clientX - start.x) < dy) { el.style.transform = `translateY(${dy}px)`; el.style.transition = 'none'; }
    };
    const up = (e) => {
      if (!start) return;
      const tc = e.changedTouches?.[0]; const dy = tc ? tc.clientY - start.y : 0; const fast = Date.now() - start.at < 300;
      el.style.transition = 'transform .25s cubic-bezier(.2,.7,.2,1)';
      if (dy > 140 || (fast && dy > 60)) { el.style.transform = 'translateY(100%)'; setTimeout(onClose, 200); }
      else el.style.transform = '';
      start = null;
    };
    el.addEventListener('touchstart', down, { passive: true });
    el.addEventListener('touchmove', move, { passive: true });
    el.addEventListener('touchend', up, { passive: true });
    return () => { el.removeEventListener('touchstart', down); el.removeEventListener('touchmove', move); el.removeEventListener('touchend', up); };
  }, [phone, mode]); // eslint-disable-line react-hooks/exhaustive-deps
  // Lyrics sit on the blurred cover, like the now-playing view does.
  const np = player.nowPlaying;
  const bg = mode === 'lyrics' ? (np?.artId ? jf.imageUrl(np.artId, { maxHeight: 640 }) : np?.artUrl || null) : null;
  return (
    <aside ref={rootRef} className={`rightpanel ${bg ? 'with-bg' : ''}`}>
      {bg && <div className="panel-bg" style={{ backgroundImage: `url("${bg}")` }} />}
      <div className="panel-header">
        <button className="icon-btn" onClick={close} title={t('Close panel')}>{phone ? <ChevronDown /> : <Close />}</button>
        {phone && mode === 'queue'
          ? <span className="title"><small>{from.kind}</small>{from.name}</span>
          : <span className="title">{titles[mode]}</span>}
      </div>
      {mode !== 'npv' && (
        <div className="tabs" style={{ gridRow: 'auto' }}>
          <button className={mode === 'queue' ? 'on' : ''} onClick={() => onMode('queue')}>{t('Queue')}</button>
          <button className={mode === 'lyrics' ? 'on' : ''} onClick={() => onMode('lyrics')}>{t('Lyrics')}</button>
        </div>
      )}
      <div className="panel-body">
        {mode === 'npv' && (
          <NowPlaying
            player={player} jf={jf}
            onOpenArtist={onOpenArtist} onOpenAlbum={onOpenAlbum}
            onShowQueue={() => onMode('queue')}
          />
        )}
        {mode === 'queue' && <Queue player={player} jf={jf} onOpenArtist={onOpenArtist} onOpenAlbum={onOpenAlbum} onLike={onLike} onAddTo={onAddTo} playlists={playlists} />}
        {mode === 'lyrics' && <Lyrics player={player} jf={jf} />}
      </div>
    </aside>
  );
}
