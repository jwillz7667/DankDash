/**
 * Single source of truth for vendor image object keys in R2 (audit L-10).
 *
 * Every vendor-uploaded image lives at exactly one shape:
 *
 *   dispensaries/<dispensary uuid>/<family>/<uuidv7>.<jpg|png|webp>
 *
 * where `<family>` is `brand`, `listings` or `products`. The upload minters
 * produce only this shape ({@link mintDispensaryImageKey}), and every bind
 * path (listing / product / brand PATCH) accepts a NEW key only when it parses
 * with {@link parseDispensaryImageKey} and names the caller's own dispensary.
 *
 * Why a strict allowlist regex rather than "starts with the tenant prefix and
 * has no `..` segment": keys are rendered as URL paths against the public
 * bucket domain. A prefix check plus a segment check still admitted
 * `dispensaries/<self>/listings/%2e%2e/%2e%2e/<other>/x.jpg` (percent-encoded
 * dot segments that a CDN or browser may decode and normalize) and
 * `dispensaries/<self>/listings/..\..\<other>/x.jpg` (backslashes that WHATWG
 * URL parsing treats as `/`). The pattern below is built only from literal
 * characters: lowercase hex, `-`, `/`, `.` and the three extensions, so `%`,
 * `\`, dot segments, query strings, fragments and doubled slashes are all
 * rejected by construction.
 */
import { uuidv7 } from 'uuidv7';

export const IMAGE_KEY_FAMILIES = ['brand', 'listings', 'products'] as const;
export type ImageKeyFamily = (typeof IMAGE_KEY_FAMILIES)[number];

export const IMAGE_EXTENSIONS = ['jpg', 'png', 'webp'] as const;
export type ImageExtension = (typeof IMAGE_EXTENSIONS)[number];

/** Upload ceiling for every vendor image family: 5 MiB. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Content type each extension must be stored with. */
export const EXTENSION_CONTENT_TYPES: Readonly<Record<ImageExtension, string>> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_V7 = '[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const KEY_PATTERN = new RegExp(
  `^dispensaries/(${UUID})/(${IMAGE_KEY_FAMILIES.join('|')})/(${UUID_V7})\\.(${IMAGE_EXTENSIONS.join('|')})$`,
  'u',
);

export interface ParsedImageKey {
  readonly dispensaryId: string;
  readonly family: ImageKeyFamily;
  readonly objectId: string;
  readonly extension: ImageExtension;
}

function isFamily(value: string): value is ImageKeyFamily {
  return (IMAGE_KEY_FAMILIES as readonly string[]).includes(value);
}

function isExtension(value: string): value is ImageExtension {
  return (IMAGE_EXTENSIONS as readonly string[]).includes(value);
}

/** Parse a key against the strict allowlist shape; null when it does not match. */
export function parseDispensaryImageKey(key: string): ParsedImageKey | null {
  const match = KEY_PATTERN.exec(key);
  if (match === null) return null;
  const [, dispensaryId, family, objectId, extension] = match;
  if (
    dispensaryId === undefined ||
    objectId === undefined ||
    family === undefined ||
    extension === undefined ||
    !isFamily(family) ||
    !isExtension(extension)
  ) {
    return null;
  }
  return { dispensaryId, family, objectId, extension };
}

/**
 * True when `key` has the strict minted shape, names `dispensaryId`, and sits
 * in one of the allowed `families`. Dispensary ids are compared lowercase: the
 * pattern only admits lowercase hex, and ids reach us from the DB or a header
 * that may be upper-cased.
 */
export function isDispensaryImageKeyOwnedBy(
  dispensaryId: string,
  key: string,
  families: readonly ImageKeyFamily[],
): boolean {
  const parsed = parseDispensaryImageKey(key);
  return (
    parsed !== null &&
    parsed.dispensaryId === dispensaryId.toLowerCase() &&
    families.includes(parsed.family)
  );
}

export function dispensaryImagePrefix(dispensaryId: string, family: ImageKeyFamily): string {
  return `dispensaries/${dispensaryId.toLowerCase()}/${family}/`;
}

/** Mint a fresh key of the strict shape. The only producer of vendor image keys. */
export function mintDispensaryImageKey(
  dispensaryId: string,
  family: ImageKeyFamily,
  extension: ImageExtension,
): string {
  return `${dispensaryImagePrefix(dispensaryId, family)}${uuidv7()}.${extension}`;
}
