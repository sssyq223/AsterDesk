const CITATION_MARKER = /cite(?:[^]+)*/gu;

/** Hide provider citation control markers while preserving Markdown source offsets. */
export function hideCitationMarkers(source: string): string {
  return source.replace(CITATION_MARKER, (marker) => " ".repeat(marker.length));
}
