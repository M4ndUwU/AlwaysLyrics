const coverMarker = '(?:歌ってみた|カバー|커버(?:곡)?|cover(?:ed)?(?:\\s+by)?)';
const coverTag = new RegExp(`[【\\[（(]\\s*${coverMarker}(?=[\\s:：】\\]）)]).*?[】\\]）)]`, 'gi');
const coverBy = /(?:^|\s|[【[(])(?:cover(?:ed)?\s+by)\s+([^】\])]+)[】\])]?[\s]*$/i;
const coverSuffix = /\s+(?:歌ってみた|カバー|커버(?:곡)?|cover)$/i;
const bareEnglishCover = /\S\s+cover$/i;
const videoTag = /[【\[（(]\s*(?:official\s+(?:music\s+)?(?:video|audio)|music\s+video|m\/?v|lyrics?\s+video)\s*[】\]）)]/gi;

function cleanText(value) {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ');
}

export function matchText(value) {
  return cleanText(value)
    .replace(videoTag, '')
    .replace(/\s+(?:-\s*|\(\s*)?(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?\)?$/i, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]/gu, '');
}

export function isTrackMatch(lyric, { title, artist }) {
  if (title) {
    const expectedTitle = matchText(title);
    if (!expectedTitle || matchText(lyric.trackName) !== expectedTitle) return false;
  }
  if (!artist) return Boolean(title);
  const expected = matchText(artist.replace(/\s*-\s*topic$/i, '').replace(/vevo$/i, '') || artist);
  if (!expected) return false;
  if (matchText(lyric.artistName) === expected) return true;
  const leadArtist = String(lyric.artistName).split(/\s+(?:feat\.?|ft\.?)\s+/i)[0];
  return matchText(leadArtist) === expected;
}

export function buildTrackQueries(title, artist, extractCover) {
  const rawTitle = cleanText(title);
  const channel = cleanText(artist);
  if (!extractCover) return [{ title: rawTitle, artist: channel }];

  const performer = cleanText(rawTitle.match(coverBy)?.[1]) || channel;
  const titleWithoutCover = rawTitle.replace(coverTag, '').replace(coverBy, '').replace(coverSuffix, '');
  const hasLeadingCoverTag = new RegExp(`^[【\\[(]\\s*${coverMarker}`, 'i').test(rawTitle);
  const cleaned = titleWithoutCover.replace(videoTag, '').trim();
  if (rawTitle === titleWithoutCover) return [{ title: cleaned, artist: channel }];

  const song = cleaned.replace(/\s*[【\[][^【】\[\]]*[】\]]\s*$/, '').replace(/[\s/|–—-]+$/, '').trim();
  if (!song) return [{ title: rawTitle, artist: channel }];
  const split = song.match(/^(.+?)\s+(\/|[-–—])\s+(.+)$/u);
  if (!split) {
    const tryExact = bareEnglishCover.test(rawTitle) && channel && rawTitle.replace(coverSuffix, '').trim() === song;
    return [
      ...(tryExact ? [{ title: rawTitle, artist: channel, cover: true }] : []),
      ...(performer ? [{ title: song, artist: performer, cover: true }] : []),
      { title: song, artist: '', cover: true },
    ];
  }

  const [, left, separator, right] = split;
  if (separator === '/' || matchText(right) === matchText(performer)) {
    return [
      ...(performer ? [{ title: left, artist: performer, cover: true }] : []),
      ...(matchText(right) !== matchText(performer) ? [{ title: left, artist: right, cover: true }] : []),
      { title: left, artist: '', cover: true },
    ];
  }
  const first = hasLeadingCoverTag ? { title: left, artist: right } : { title: right, artist: left };
  return [
    { ...first, cover: true },
    { title: first.artist, artist: first.title, cover: true },
    { title: first.title, artist: '', cover: true },
  ];
}
