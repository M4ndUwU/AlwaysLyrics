function buildLyricTimeline(lyric) {
  return Object.entries(lyric || {})
    .flatMap(([timestamp, lines]) => {
      const time = Number(timestamp);
      return Number.isFinite(time) && Array.isArray(lines) ? [{ time, lines }] : [];
    })
    .sort((a, b) => a.time - b.time);
}

function findActiveLyricIndex(timeline, progress) {
  let start = 0;
  let end = timeline.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (timeline[middle].time <= progress) start = middle + 1;
    else end = middle;
  }
  return start - 1;
}

if (typeof module !== 'undefined') module.exports = { buildLyricTimeline, findActiveLyricIndex };
