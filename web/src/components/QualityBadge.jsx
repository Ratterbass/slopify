// Shows the format reported by the server's stream policy, not an estimate
// based on client-selected settings or measured network traffic.
import React, { useEffect, useState } from 'react';
import { t } from '../i18n.js';

const khz = (hz) => { const k = hz / 1000; return `${Number.isInteger(k) ? k : k.toFixed(1)}kHz`; };

export function formatLabel(f) {
  if (!f?.codec) return null;
  if (f.lossless) return [f.codec, f.bitDepth && f.bitDepth > 16 ? `${f.bitDepth}-bit` : null, f.sampleRate ? khz(f.sampleRate) : null].filter(Boolean).join(' ');
  return f.bitrate ? `${f.codec} ${Math.round(f.bitrate / 1000)}kbps` : f.codec;
}

/** The now-playing track's delivered format, as { text, lossless } (or null). */
export function useQuality(player, jf) {
  const id = player?.nowPlaying?.itemId || null;
  const [fmt, setFmt] = useState(null);
  useEffect(() => {
    if (!id || !jf?.deliveryQuality) { setFmt(null); return undefined; }
    let alive = true;
    const track = player?.current?.Id === id ? player.current : player?.queue?.find?.((item) => item.Id === id) || null;
    jf.deliveryQuality(id, track).then((f) => { if (alive) setFmt(f); }).catch(() => { if (alive) setFmt(null); });
    return () => { alive = false; };
  }, [id, jf, player?.current, player?.queue]);
  const text = formatLabel(fmt);
  return text ? { text, lossless: !!fmt.lossless } : null;
}

export default function QualityBadge({ quality, className = '' }) {
  if (!quality) return null;
  return (
    <span className={`quality-badge ${quality.lossless ? 'lossless' : ''} ${className}`} title={quality.lossless ? t('Lossless') : t('Compressed')}>
      {quality.text}
    </span>
  );
}
