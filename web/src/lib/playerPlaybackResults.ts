// What the player makes of a playback port's answers (`PlaybackServiceClientPort`), where that needs nothing of the
// player's own state: the closed route report and its log line, the class a failure is reported under, and the copy
// for a refusal Hearth names without a sentence.

import {
  sendPlaybackRoute,
  type CastFailReason,
  type PlaybackRouteFailure,
  type PlaybackRouteReport,
} from './diagnosticsReport';
import type { Failure } from './remux';

export function playbackRouteLog(report: PlaybackRouteReport) {
  console.info(`[Den playback] ${JSON.stringify(report)}`);
  sendPlaybackRoute(report);
}

export function routeFailure(failure: Failure): PlaybackRouteFailure {
  switch (failure) {
    case 'sourceUnavailable':
      return 'source_unavailable';
    case 'timedOut':
      return 'timed_out';
    case 'temporarilyUnavailable':
      return 'temporarily_unavailable';
    case 'noCopy':
      return 'no_copy';
    case 'noFit':
      return 'no_fit';
    default:
      return failure;
  }
}

export function automaticRetryNotice(failure: Failure): string {
  if (failure === 'busy') return 'The player is busy—trying again…';
  if (failure === 'starting') return 'The release is still being prepared—trying again…';
  if (failure === 'transcode') return 'The release is still being converted—trying again…';
  if (failure === 'timedOut') return 'The playback server took too long to answer—trying again…';
  return 'The playback service was temporarily unavailable—trying again…';
}

/**
 * Why the direct path can't play here, for a cause Hearth gave (its neutral alias) that will not pass by trying
 * again; else undefined. Hearth's legacy session answer names the cause without a sentence, so the copy is Den's.
 */
export function directRuledOut(neutralCause: string | undefined): string | undefined {
  if (neutralCause === 'source_auth_refused')
    return 'Your source service refused this Hearth’s API key';
  if (neutralCause === 'source_plan_unsupported')
    return 'Your source service’s plan doesn’t include streaming';
  return undefined;
}
export const NO_DIRECT_PATH = 'This Hearth has no source service to play from directly';

/** `message`, folded into one of den-edge's allowlisted cast-failure classes — never the message itself. */
export function castFailReasonOf(message: string): CastFailReason {
  if (message === 'Invalid media URL') return 'invalid_media';
  if (message.includes('nothing played')) return 'lan_unreachable';
  if (message.includes('could not load') || message.includes('could not continue'))
    return 'media_error';
  if (message.includes('Cast SDK') || message.includes('no-cast-page'))
    return 'receiver_not_loaded';
  return 'other';
}
