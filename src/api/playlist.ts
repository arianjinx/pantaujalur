const MIN_SEGMENT_S = 1;

export type NewestSegment = { uri: string; duration: number; ended: boolean };

export function newestSegmentEntry(playlist: string): NewestSegment | null {
  let newest: { duration: number; uri: string } | null = null;
  let duration: number | null = null;
  for (const line of playlist.split(/\r?\n/).map((l) => l.trim())) {
    if (line.startsWith("#EXTINF:"))
      duration = Number.parseFloat(line.slice("#EXTINF:".length));
    else if (line && !line.startsWith("#") && duration !== null) {
      if (duration >= MIN_SEGMENT_S || !newest)
        newest = { duration, uri: line };
      duration = null;
    }
  }
  if (!newest) return null;
  return { ...newest, ended: playlist.includes("#EXT-X-ENDLIST") };
}
