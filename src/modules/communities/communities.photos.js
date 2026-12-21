/**
 * Photos on a community post (up to 4).
 *
 * How a photo gets there, built to scale:
 *   1. the app shrinks it on the phone (1600 px JPEG, a few hundred KB)
 *   2. POST /api/media/post-photo-upload-url → a presigned PUT, size-locked
 *   3. the app PUTs the file straight to R2 (the media bucket, behind the
 *      CDN): the bytes never pass through this API
 *   4. the new post lists the photos' public URLs; checkPostPhotos makes sure
 *      each one is this user's own upload and that the file is really there
 *
 * The post stores only the URLs. The CDN serves the files with a one-year
 * immutable cache (a key never changes), so feeds stay light however many
 * people scroll them.
 */
const { HttpError } = require('../../shared/http');
const storage = require('../../infra/storage');

const MAX_PHOTOS = 4;
const FILE_NAME = /^[a-f0-9]{24}\.(jpg|png|webp)$/; // what the upload route makes

/**
 * Checks the `photos` sent with a new post. Returns the list to save
 * ([] when there are none), or throws a 400.
 */
async function checkPostPhotos(value, userId) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, 'Photos must be a list');
  const urls = [...new Set(value)];
  if (urls.length > MAX_PHOTOS) throw new HttpError(400, `Up to ${MAX_PHOTOS} photos per post`);

  // Only photos this account uploaded for posts: nobody can attach someone
  // else's file, or any other link.
  const prefix = storage.publicUrl(`posts/${userId}/`);
  const keys = urls.map((url) => {
    const name = typeof url === 'string' && url.startsWith(prefix) ? url.slice(prefix.length) : '';
    if (!FILE_NAME.test(name)) throw new HttpError(400, 'Add photos from the app', 'BAD_PHOTO');
    return `posts/${userId}/${name}`;
  });

  // The upload finished? (A quick HEAD each, all at once.)
  const found = await Promise.all(keys.map((key) => storage.exists({ key, bucket: 'media' })));
  if (found.includes(false)) {
    throw new HttpError(400, 'A photo did not finish uploading. Try again.', 'PHOTO_NOT_UPLOADED');
  }
  return urls;
}

module.exports = { MAX_PHOTOS, checkPostPhotos };
