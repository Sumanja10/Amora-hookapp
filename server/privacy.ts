/**
 * What other people are allowed to see.
 *
 * toPublicProfile() is an ALLOW-LIST: a field only reaches another member if it is named here.
 * New fields added to UserProfile are private by default.
 */

/** Dark placeholder shown instead of a private photo the viewer is not allowed to see. */
export const LOCKED_PHOTO =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 500">' +
      '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0" stop-color="#3e133a"/><stop offset="1" stop-color="#140618"/>' +
      '</linearGradient></defs><rect width="400" height="500" fill="url(#g)"/></svg>',
  );

const PUBLIC_FIELDS = [
  'id',
  'displayName',
  'age',
  'university',
  'studyArea',
  'genderIdentity',
  'lookingFor',
  'intent',
  'intentions',
  'bio',
  'videoIntro',
  'interests',
  'campusZone',
  'verifiedAdult',
  'isAvailable',
  'availableUntil',
  'availableNote',
  'circles',
  'lastActive',
  'isCreator',
  'role',
  'locationArea',
  'subCampus',
  'faculty',
  'academicYear',
  'region',
  'distanceKm',
  'radarBearing',
  'showApproximateArea',
  'discreetMode',
] as const;

/**
 * The view of someone else's profile.
 * Never includes: email, date of birth, privacy settings, earnings, suspension or verification
 * details, account type, exact coordinates, or the URL of a private photo the viewer cannot see.
 */
export function toPublicProfile(p: any, opts: { isMatched?: boolean } = {}): any {
  const out: Record<string, unknown> = {};
  for (const key of PUBLIC_FIELDS) {
    if (p[key] !== undefined) out[key] = p[key];
  }
  out.photos = (Array.isArray(p.photos) ? p.photos : []).map((photo: any) => {
    const locked = photo.visibility === 'matched-only' && !opts.isMatched;
    return locked
      ? { id: photo.id, url: LOCKED_PHOTO, visibility: photo.visibility, position: photo.position, isLocked: true }
      : { ...photo, isLocked: false };
  });
  return out;
}

/** A payment as shown to one viewer: only the payer sees the full phone number. */
export function toPaymentView(payment: any, viewerId: string): any {
  if (payment.senderId === viewerId) return payment;
  const phone = String(payment.phoneNumber || '');
  return { ...payment, phoneNumber: phone ? '•••••' + phone.slice(-3) : '' };
}

const DATA_IMAGE = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/;

/** Photo sources we accept: our own /images files, https links, or small embedded images. */
export function isValidPhotoUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.length === 0 || url.length > 3_000_000) return false;
  if (url.startsWith('/images/')) return !url.includes('..');
  if (url.startsWith('https://')) return url.length <= 2000;
  return DATA_IMAGE.test(url);
}