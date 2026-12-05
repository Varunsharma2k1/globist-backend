/**
 * Every Indian state and union territory: a region hub exists for each one,
 * whether or not a Region row exists in the database. Codes are the map /
 * places state codes (places/gazetteer.json), so tapes geocoded to a state
 * land on its hub. Mirrored in the app: mobile/src/data/indiaStates.js.
 *
 * "Live" regions (HUB_LIVE_REGIONS) show trips and operators; the rest show
 * the guide (news, events, spots, tapes, communities) with trips "launching soon".
 */
const env = require('../../config/env');

// [code, key, name, zone]
const ROWS = [
  ['HP', 'himachal-pradesh', 'Himachal Pradesh', 'North'],
  ['UK', 'uttarakhand', 'Uttarakhand', 'North'],
  ['LA', 'ladakh', 'Ladakh', 'North'],
  ['JK', 'jammu-kashmir', 'Jammu & Kashmir', 'North'],
  ['PB', 'punjab', 'Punjab', 'North'],
  ['HR', 'haryana', 'Haryana', 'North'],
  ['CH', 'chandigarh', 'Chandigarh', 'North'],
  ['DL', 'delhi', 'Delhi', 'North'],
  ['UP', 'uttar-pradesh', 'Uttar Pradesh', 'North'],
  ['RJ', 'rajasthan', 'Rajasthan', 'West'],
  ['GJ', 'gujarat', 'Gujarat', 'West'],
  ['MH', 'maharashtra', 'Maharashtra', 'West'],
  ['GA', 'goa', 'Goa', 'West'],
  ['DH', 'dadra-nagar-haveli-daman-diu', 'Dadra & Nagar Haveli and Daman & Diu', 'West'],
  ['MP', 'madhya-pradesh', 'Madhya Pradesh', 'Central'],
  ['CG', 'chhattisgarh', 'Chhattisgarh', 'Central'],
  ['KL', 'kerala', 'Kerala', 'South'],
  ['KA', 'karnataka', 'Karnataka', 'South'],
  ['TN', 'tamil-nadu', 'Tamil Nadu', 'South'],
  ['AP', 'andhra-pradesh', 'Andhra Pradesh', 'South'],
  ['TS', 'telangana', 'Telangana', 'South'],
  ['PY', 'puducherry', 'Puducherry', 'South'],
  ['WB', 'west-bengal', 'West Bengal', 'East'],
  ['OD', 'odisha', 'Odisha', 'East'],
  ['BR', 'bihar', 'Bihar', 'East'],
  ['JH', 'jharkhand', 'Jharkhand', 'East'],
  ['SK', 'sikkim', 'Sikkim', 'Northeast'],
  ['ML', 'meghalaya', 'Meghalaya', 'Northeast'],
  ['AS', 'assam', 'Assam', 'Northeast'],
  ['AR', 'arunachal-pradesh', 'Arunachal Pradesh', 'Northeast'],
  ['NL', 'nagaland', 'Nagaland', 'Northeast'],
  ['MN', 'manipur', 'Manipur', 'Northeast'],
  ['MZ', 'mizoram', 'Mizoram', 'Northeast'],
  ['TR', 'tripura', 'Tripura', 'Northeast'],
  ['AN', 'andaman-nicobar', 'Andaman & Nicobar', 'Islands'],
  ['LD', 'lakshadweep', 'Lakshadweep', 'Islands'],
];

const STATES = ROWS.map(([code, key, name, zone]) => ({ code, key, name, zone }));
const STATE_BY_REGION_KEY = new Map(STATES.map((s) => [s.key, s]));

const LIVE = new Set(env.hub.liveRegions);
const isLive = (regionKey) => LIVE.has(regionKey);

module.exports = { STATES, STATE_BY_REGION_KEY, isLive };
