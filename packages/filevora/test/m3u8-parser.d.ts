// Minimal types for the test-only `m3u8-parser` devDependency (it ships none).
declare module 'm3u8-parser' {
  export interface ParsedPlaylist {
    uri: string;
    attributes: {
      BANDWIDTH?: number;
      'AVERAGE-BANDWIDTH'?: string | number;
      RESOLUTION?: { width: number; height: number };
      'FRAME-RATE'?: number;
      CODECS?: string;
      AUDIO?: string;
    };
  }
  export interface ParsedSegment {
    uri: string;
    duration: number;
    map?: { uri: string };
  }
  export interface ParsedManifest {
    version?: number;
    playlists?: ParsedPlaylist[];
    mediaGroups?: {
      AUDIO?: Record<
        string,
        Record<
          string,
          { uri?: string; default?: boolean; autoselect?: boolean }
        >
      >;
    };
    independentSegments?: boolean;
    endList?: boolean;
    playlistType?: string;
    targetDuration?: number;
    segments: ParsedSegment[];
  }
  export class Parser {
    manifest: ParsedManifest;
    push(chunk: string): void;
    end(): void;
  }
}
