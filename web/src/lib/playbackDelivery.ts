/**
 * How a stream reaches this player: `direct` plays the source's own stream, `converted` plays it through Den Remux.
 * Stored as `den.preferredPlaybackSource`.
 */
export type PlaybackDelivery = 'direct' | 'converted';

/**
 * A stored delivery preference, read in today's terms. Values written before the neutral names (`torbox`,
 * `den-remux`) read as the delivery they meant, so a saved choice survives; anything else is no preference.
 */
export function playbackDeliveryOf(value: unknown): PlaybackDelivery | undefined {
  if (value === 'direct' || value === 'torbox') return 'direct';
  if (value === 'converted' || value === 'den-remux') return 'converted';
  return undefined;
}
