/**
 * Which photo a hub item ("Happening now" / "Don't miss") shows.
 *
 *   1. Its own photo (itemPhotos.js): a picture of the thing itself, such as
 *      the dish for a food item or the houseboat for a houseboat stay.
 *   2. Else the photo of the spot it's about (spotPhotos.js), which is
 *      right for items like "Gurudongmar Lake" that ARE the spot.
 *   3. Else none: the app picks one (see the app's hubImages.js).
 *
 * Why the order matters: a spot photo shows the place (a valley, a city), so
 * a food item that only borrowed its spot's photo showed mountains instead
 * of the food.
 */
const SPOT_PHOTOS = require('./spotPhotos');
const ITEM_PHOTOS = require('./itemPhotos');

/** @returns {{ url: string, credit: string }} empty strings when there is none */
function photoForItem(item) {
  let photo = ITEM_PHOTOS[item.slug];
  if (!photo) photo = SPOT_PHOTOS[item.place];
  if (!photo) return { url: '', credit: '' };
  return { url: photo[0], credit: photo[1] || '' };
}

module.exports = { photoForItem };
