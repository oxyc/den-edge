// The player's typed ports to the services it plays through, beside `ContentServiceClientPort` (content) and
// `LibraryServiceClientPort` (library). Each port names what the player asks of one service and nothing of how it is
// reached, so a part of the player that takes a port can be moved, or handed a fake, without knowing the transport.
// The defaults are today's clients, unchanged.

import { startPlayback } from './playback';
import {
  endSession,
  listReleases,
  login,
  reassertGrant,
  reportFailure,
  segmentAnswer,
  sendHeartbeat,
  startSession,
} from './remux';
import { checkSubtitleResync, resyncSubtitle } from './subtitleResync';
import { fetchSourceList, prepareSource } from './titleSources';

/** A title's sources: the list to choose from, a source made ready to play, and Remux's own release list. */
export interface SourceServiceClientPort {
  list: typeof fetchSourceList;
  prepare: typeof prepareSource;
  releases: typeof listReleases;
}

/** Subtitle timing: whether a track needs resyncing, and the resynced track. */
export interface SubtitleServiceClientPort {
  checkResync: typeof checkSubtitleResync;
  resync: typeof resyncSubtitle;
}

/** A playback session: Hearth's neutral session, or a legacy Remux session and its controls. */
export interface PlaybackServiceClientPort {
  start: typeof startPlayback;
  startSession: typeof startSession;
  end: typeof endSession;
  heartbeat: typeof sendHeartbeat;
  reassertGrant: typeof reassertGrant;
  reportFailure: typeof reportFailure;
  segmentAnswer: typeof segmentAnswer;
  login: typeof login;
}

export interface PlayerServices {
  sources: SourceServiceClientPort;
  subtitles: SubtitleServiceClientPort;
  playback: PlaybackServiceClientPort;
}

export const playerServices: PlayerServices = {
  sources: { list: fetchSourceList, prepare: prepareSource, releases: listReleases },
  subtitles: { checkResync: checkSubtitleResync, resync: resyncSubtitle },
  playback: {
    start: startPlayback,
    startSession,
    end: endSession,
    heartbeat: sendHeartbeat,
    reassertGrant,
    reportFailure,
    segmentAnswer,
    login,
  },
};
