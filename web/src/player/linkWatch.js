// Record stalls so prefetching can pause without changing playback quality.
let lastStarve = 0;
export function noteStarve() { lastStarve = Date.now(); }
export const starvedWithin = (ms) => Date.now() - lastStarve < ms;
