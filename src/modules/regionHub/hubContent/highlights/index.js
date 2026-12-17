/** All spot highlights by spot key: { [spotKey]: [{ name, note }] }. */
const rows = Object.assign(
  {},
  require('./north'),
  require('./west'),
  require('./south'),
  require('./east'),
  require('./northeast')
);

module.exports = Object.fromEntries(
  Object.entries(rows).map(([key, list]) => [key, list.map(([name, note]) => ({ name, note }))])
);
