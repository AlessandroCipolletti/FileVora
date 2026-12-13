/**
 * Small HLS playlist parser and the master-playlist rewrite done once at
 * publish time (FFmpeg omits FRAME-RATE and EXT-X-INDEPENDENT-SEGMENTS in the
 * master). No runtime dependency.
 *
 * @experimental HLS output (ADR 0030).
 */

/** @experimental */
export interface HlsMasterVariant {
  uri: string;
  bandwidth: number;
  averageBandwidth?: number;
  resolution: { width: number; height: number };
  /** Omitted when FFmpeg did not write CODECS (older builds). Still valid HLS. */
  codecs?: string;
  audioGroup?: string;
}

/** @experimental */
export interface HlsMasterAudio {
  groupId: string;
  uri: string;
  channels?: string;
}

/** @experimental */
export interface HlsMediaPlaylist {
  targetDuration: number;
  segments: Array<{ uri: string; duration: number }>;
  map?: string;
  endList: boolean;
  playlistType?: string;
}

/** Group id written into the rewritten master for the shared audio rendition. */
const AUDIO_GROUP_ID = 'aud';

function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** Parse an attribute list (`A=1,B="x,y",C=WxH`). Quoted values keep their commas. */
function parseAttributes(list: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  const pattern = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  for (const match of list.matchAll(pattern)) {
    const key = match[1];
    const raw = match[2] ?? '';
    if (!key) continue;
    attributes[key] = raw.startsWith('"') ? raw.slice(1, -1) : raw;
  }
  return attributes;
}

function tagValue(line: string, tag: string): string | undefined {
  return line.startsWith(`${tag}:`) ? line.slice(tag.length + 1) : undefined;
}

export function parseMasterPlaylist(text: string): {
  variants: HlsMasterVariant[];
  audio?: HlsMasterAudio;
} {
  const variants: HlsMasterVariant[] = [];
  let audio: HlsMasterAudio | undefined;
  let pending: Record<string, string> | undefined;
  for (const line of lines(text)) {
    const media = tagValue(line, '#EXT-X-MEDIA');
    if (media !== undefined) {
      const attributes = parseAttributes(media);
      if (
        attributes.TYPE === 'AUDIO' &&
        attributes.URI &&
        attributes['GROUP-ID'] &&
        !audio
      ) {
        audio = {
          groupId: attributes['GROUP-ID'],
          uri: attributes.URI,
          ...(attributes.CHANNELS ? { channels: attributes.CHANNELS } : {}),
        };
      }
      continue;
    }
    const streamInf = tagValue(line, '#EXT-X-STREAM-INF');
    if (streamInf !== undefined) {
      pending = parseAttributes(streamInf);
      continue;
    }
    if (line.startsWith('#')) continue;
    if (!pending) continue;
    const [width, height] = (pending.RESOLUTION ?? '')
      .split('x')
      .map((value) => Number(value));
    const average = Number(pending['AVERAGE-BANDWIDTH']);
    variants.push({
      uri: line,
      bandwidth: Number(pending.BANDWIDTH) || 0,
      ...(average > 0 ? { averageBandwidth: average } : {}),
      resolution: { width: width || 0, height: height || 0 },
      ...(pending.CODECS ? { codecs: pending.CODECS } : {}),
      ...(pending.AUDIO ? { audioGroup: pending.AUDIO } : {}),
    });
    pending = undefined;
  }
  return { variants, ...(audio ? { audio } : {}) };
}

/**
 * Stable master playlist: ascending bandwidth, `EXT-X-INDEPENDENT-SEGMENTS`,
 * `FRAME-RATE` with three decimals, FFmpeg-measured bandwidth and codecs kept.
 * Version 7 for fMP4 (EXT-X-MAP in media playlists), 6 for MPEG-TS.
 */
export function renderMasterPlaylist(input: {
  variants: HlsMasterVariant[];
  audio?: HlsMasterAudio;
  frameRate: number;
  segmentFormat?: 'fmp4' | 'ts';
}): string {
  const version = input.segmentFormat === 'ts' ? 6 : 7;
  const out = ['#EXTM3U', `#EXT-X-VERSION:${version}`];
  out.push('#EXT-X-INDEPENDENT-SEGMENTS');
  if (input.audio) {
    out.push(
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="${AUDIO_GROUP_ID}",NAME="default",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="${input.audio.channels ?? '2'}",URI="${input.audio.uri}"`,
    );
  }
  const frameRate = input.frameRate.toFixed(3);
  const variants = [...input.variants].sort(
    (a, b) => a.bandwidth - b.bandwidth || a.uri.localeCompare(b.uri),
  );
  for (const variant of variants) {
    const attributes = [
      `BANDWIDTH=${Math.round(variant.bandwidth)}`,
      ...(variant.averageBandwidth
        ? [`AVERAGE-BANDWIDTH=${Math.round(variant.averageBandwidth)}`]
        : []),
      `RESOLUTION=${variant.resolution.width}x${variant.resolution.height}`,
      `FRAME-RATE=${frameRate}`,
      ...(variant.codecs ? [`CODECS="${variant.codecs}"`] : []),
      ...(input.audio ? [`AUDIO="${AUDIO_GROUP_ID}"`] : []),
    ];
    out.push(`#EXT-X-STREAM-INF:${attributes.join(',')}`, variant.uri);
  }
  return `${out.join('\n')}\n`;
}

export function parseMediaPlaylist(text: string): HlsMediaPlaylist {
  let targetDuration = 0;
  let map: string | undefined;
  let endList = false;
  let playlistType: string | undefined;
  let duration: number | undefined;
  const segments: Array<{ uri: string; duration: number }> = [];
  for (const line of lines(text)) {
    const target = tagValue(line, '#EXT-X-TARGETDURATION');
    if (target !== undefined) {
      targetDuration = Number(target) || 0;
      continue;
    }
    const type = tagValue(line, '#EXT-X-PLAYLIST-TYPE');
    if (type !== undefined) {
      playlistType = type;
      continue;
    }
    const mapTag = tagValue(line, '#EXT-X-MAP');
    if (mapTag !== undefined) {
      map = parseAttributes(mapTag).URI;
      continue;
    }
    const inf = tagValue(line, '#EXTINF');
    if (inf !== undefined) {
      duration = Number(inf.split(',')[0]);
      continue;
    }
    if (line === '#EXT-X-ENDLIST') {
      endList = true;
      continue;
    }
    if (line.startsWith('#')) continue;
    if (duration !== undefined) {
      segments.push({ uri: line, duration });
      duration = undefined;
    }
  }
  return {
    targetDuration,
    segments,
    ...(map ? { map } : {}),
    endList,
    ...(playlistType ? { playlistType } : {}),
  };
}
