// A Connect transfer includes two copies of each 32-character ID and a
// queued flag, up to 76 bytes per track. 750 leaves room for the envelope
// under the server's 64 KiB command limit.
export const MAX_SHUFFLE_TRACKS = 750;
export const DEFAULT_SHUFFLE_TRACKS = 250;

export function shuffleSize(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(1, Math.min(MAX_SHUFFLE_TRACKS, Math.trunc(value)))
    : DEFAULT_SHUFFLE_TRACKS;
}

type Transfer = { trackIds: string[]; index?: number; original?: string[]; queued?: boolean[]; [key: string]: any };
// Keep the current track and upcoming tracks, filling with history only if
// there is room. Carry flags and the original shuffle order for that window.
export function boundTransfer(command: Transfer, max = MAX_SHUFFLE_TRACKS): Transfer {
  if (command.trackIds.length <= max && (command.original?.length ?? 0) <= max) return command;
  const index = Math.min(Math.max(0, (Number.isFinite(command.index) ? Math.trunc(command.index!) : 0)), Math.max(0, command.trackIds.length - 1));
  const start = Math.min(index, Math.max(0, command.trackIds.length - max));
  const trackIds = command.trackIds.slice(start, start + max), kept = new Set(trackIds);
  return { ...command, trackIds, index: index - start,
    queued: command.queued?.slice(start, start + max),
    original: command.original?.filter((id) => kept.has(id)).slice(0, max) };
}
