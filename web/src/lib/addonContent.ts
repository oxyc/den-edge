import { relayFetch } from './relayFetch';

export const READ_RESOURCES_VERSION = 1;
export const READ_RESOURCES_CLIENT_VERSION = 412;
export const READ_RESOURCES_LIBRARY_WIRE = 6;

export interface ContentIdentity {
  namespace: string;
  type: string;
  id: string;
}

export interface VideoIdentity {
  content: ContentIdentity;
  id: string;
}

export interface ProjectionContext {
  interfaceLocale: string;
  profileId: string;
  role?: 'owner' | 'kid' | 'adult' | 'visitor';
  contentPolicy: {
    maximumAge: number | null;
    unknownRatings: 'allow' | 'block';
    revision: string;
  };
  kidApprovals: ContentIdentity[];
}

export interface AddonExtra {
  name: string;
  required: boolean;
  choices?: string[];
  maximumSelections?: number;
}

export interface AddonCatalog {
  type: string;
  id: string;
  name: string;
  extras: AddonExtra[];
}

export interface ReadAddon {
  authority: string;
  manifestId: string;
  manifestVersion: string;
  name: string;
  description?: string;
  catalogs: AddonCatalog[];
  resources: Array<{
    name: string;
    types: string[];
    idPrefixes: string[];
    support: 'declared' | 'recognized' | 'executable' | 'tested';
  }>;
}

export interface Artwork {
  poster?: string;
  background?: string;
  logo?: string;
  thumbnail?: string;
}

export interface CatalogItem {
  identity: ContentIdentity;
  name: string;
  external: ContentIdentity[];
  minimumAge: number | null;
  artwork?: Artwork;
  facts?: Record<string, unknown>;
}

export interface ContentAction {
  label: string;
  category?: string;
  action:
    | { kind: 'external'; url: string }
    | {
        kind: 'catalog';
        authority: string;
        type: string;
        catalogId: string;
        arguments: Record<string, string | string[]>;
      }
    | { kind: 'content'; identity: ContentIdentity; video?: VideoIdentity };
}

export interface SubtitleTrack {
  id: string;
  language: string;
  label?: string;
  delivery?: { url?: string };
}

export interface SourceOption {
  sourceOptionId: string;
  readiness: 'ready' | 'preparing' | 'unavailable' | 'unknown';
  actions: string[];
  name?: string;
  description?: string;
  legacyTitle?: string;
  media?: { container?: string; sizeBytes?: number; [key: string]: unknown };
  subtitles?: SubtitleTrack[];
}

export interface ExternalAction {
  label: string;
  kind: 'external' | 'content';
  url?: string;
  identity?: ContentIdentity;
  video?: VideoIdentity;
}

export interface AddonVideo {
  identity: VideoIdentity;
  title?: string;
  overview?: string;
  season?: number;
  episode?: number;
  released?: string;
  runtime?: string;
  thumbnail?: string;
  behavior?: { isLive?: boolean; hasScheduledVideos?: boolean };
  sources?: SourceOption[];
  externalActions?: ExternalAction[];
  contentRef?: string;
}

export interface AddonMetadata extends CatalogItem {
  links?: ContentAction[];
  videos?: AddonVideo[];
  behavior?: { defaultVideo?: VideoIdentity; isLive?: boolean; hasScheduledVideos?: boolean };
  trailers?: Array<{ source: string; type?: string }>;
}

export interface SourceAnswer {
  sources: SourceOption[];
  externalActions: ExternalAction[];
  contentRef?: string;
}

export interface SubtitleAnswer {
  tracks: SubtitleTrack[];
}

const AUTHORITY = /^addon:[0-9a-f]{32}$/;

export function validContentIdentity(value: unknown): value is ContentIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    Object.keys(candidate).sort().join(',') === 'id,namespace,type' &&
    typeof candidate.namespace === 'string' &&
    candidate.namespace.length > 0 &&
    new TextEncoder().encode(candidate.namespace).length <= 64 &&
    typeof candidate.type === 'string' &&
    candidate.type.length > 0 &&
    new TextEncoder().encode(candidate.type).length <= 64 &&
    typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    new TextEncoder().encode(candidate.id).length <= 512
  );
}

export function validAddonIdentity(value: unknown): value is ContentIdentity {
  return validContentIdentity(value) && AUTHORITY.test(value.namespace);
}

export function validVideoIdentity(value: unknown): value is VideoIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    Object.keys(candidate).sort().join(',') === 'content,id' &&
    validContentIdentity(candidate.content) &&
    typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    new TextEncoder().encode(candidate.id).length <= 512
  );
}

const base64url = (bytes: Uint8Array): string => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** content-identity-v1 keys: field insertion is RFC 8785's lexicographic member order for these closed objects. */
export const contentIdentityKey = (identity: ContentIdentity): string =>
  `c1:${base64url(
    new TextEncoder().encode(
      JSON.stringify({ id: identity.id, namespace: identity.namespace, type: identity.type }),
    ),
  )}`;

export const videoIdentityKey = (identity: VideoIdentity): string =>
  `v1:${base64url(
    new TextEncoder().encode(
      JSON.stringify({
        content: {
          id: identity.content.id,
          namespace: identity.content.namespace,
          type: identity.content.type,
        },
        id: identity.id,
      }),
    ),
  )}`;

export const addonContentHref = (identity: ContentIdentity, video?: VideoIdentity): string => {
  const path = [identity.namespace, identity.type, identity.id]
    .map((part) => encodeURIComponent(part))
    .join('/');
  return `/addon/${path}${video ? `?video=${encodeURIComponent(video.id)}` : ''}`;
};

export class AddonReadClient {
  constructor(
    readonly base: string,
    readonly context: ProjectionContext,
    private readonly fetchImpl: typeof fetch = relayFetch,
  ) {}

  async addons(signal?: AbortSignal): Promise<ReadAddon[]> {
    const answer = await this.#operation<{ addons?: ReadAddon[] }>('addons', {}, signal);
    return Array.isArray(answer.addons) ? answer.addons : [];
  }

  async catalog(
    authority: string,
    catalog: Pick<AddonCatalog, 'id' | 'type'>,
    arguments_: Record<string, string | string[]> = {},
    signal?: AbortSignal,
  ): Promise<CatalogItem[]> {
    const answer = await this.#operation<{ items?: CatalogItem[] }>(
      'catalog',
      { authority, catalogId: catalog.id, type: catalog.type, arguments: arguments_ },
      signal,
    );
    return Array.isArray(answer.items)
      ? answer.items.filter((item) => validAddonIdentity(item?.identity))
      : [];
  }

  metadata(identity: ContentIdentity, signal?: AbortSignal): Promise<AddonMetadata> {
    return this.#operation(
      'metadata',
      {
        authority: identity.namespace,
        content: identity,
        locator: { addon: identity.namespace, type: identity.type, id: identity.id },
        arguments: {},
      },
      signal,
    );
  }

  sources(video: VideoIdentity, signal?: AbortSignal): Promise<SourceAnswer> {
    return this.#operation(
      'sources',
      {
        authority: video.content.namespace,
        content: video.content,
        video,
        locator: { addon: video.content.namespace, type: video.content.type, id: video.id },
        arguments: {},
      },
      signal,
    );
  }

  subtitles(video: VideoIdentity, signal?: AbortSignal): Promise<SubtitleAnswer> {
    return this.#operation(
      'subtitles',
      {
        authority: video.content.namespace,
        content: video.content,
        video,
        locator: { addon: video.content.namespace, type: video.content.type, id: video.id },
        arguments: {},
      },
      signal,
    );
  }

  async #operation<T>(
    operation: string,
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.base}/${operation}`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-den-read-resources': String(READ_RESOURCES_VERSION),
        'x-den-client': 'web',
        'x-den-client-version': String(READ_RESOURCES_CLIENT_VERSION),
        'x-den-library-wire': String(READ_RESOURCES_LIBRARY_WIRE),
        'x-den-interface-locale': this.context.interfaceLocale,
      },
      body: JSON.stringify({ projectionContext: this.context, request }),
      cache: 'no-store',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
    });
    const body = (await response.json().catch(() => null)) as T | { error?: string } | null;
    if (!response.ok || !body) {
      const code = body && typeof body === 'object' && 'error' in body ? body.error : undefined;
      throw new Error(code || `read_${response.status}`);
    }
    return body as T;
  }
}
