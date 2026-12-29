/** English only for now (D109). The fee words on a card come from the price list, which is English too. */
export const chargeStrings = {
  title: 'Fast chargers', order: 'Order', cheapest: 'Cheapest', nearest: 'Nearest',
  limit: (miles: number) => `${miles} miles`, settings: 'Settings', noNycLong: 'Exclude New York City', within: 'Within', here: 'Use my location',
  finding: 'Finding you…', measuring: 'Measuring the drives…', stillHere: 'Still looking for you.', off: 'Location is turned off for Dale.', missed: 'Your location didn’t come through.',
  outside: 'You’re outside New Jersey, New York, Connecticut and Pennsylvania.', from: 'Distances are from Hackensack, NJ.', last: 'Distances are from where you last were.',
  found: (n: number) => `${n} ${n === 1 ? 'charging place' : 'charging places'}`, none: (miles: number, longest = false, noNyc = false) => `No fast chargers within ${miles} miles${noNyc ? ' outside New York City' : ''}.${longest ? '' : ' Try a longer distance.'}`,
  failed: 'The charger list didn’t load.', busy: 'That was a lot of looks at once. Wait a minute, then try again.', retry: 'Try again', more: 'Show more',
  noPrice: 'Price not listed', free: 'Free', upTo: (price: string) => `Up to ${price}`, now: '/kWh now', kwh: '/kWh', perMinute: '/min', varies: 'Varies by time',
  next: (price: string, time: string) => `${price} from ${time}`, priceFrom: (day: string) => `Price from ${day}`, mayDiffer: 'so it may have changed', old: (months: number) => `Price is ${months} ${months === 1 ? 'month' : 'months'} old`, live: (company: string) => `See today’s price at ${company}`, checked: (day: string) => `Checked ${day}`,
  tesla: 'Price for Tesla owners', closed: 'Closed right now', roadMiles: 'mi', noMiles: 'No miles', someMissing: 'Some road miles didn’t load.', details: 'Details',
  chargers: (n: number) => `${n} ${n === 1 ? 'charger' : 'chargers'}`, power: (kw: number) => `up to ${kw} kW`, nacs: 'NACS plug', ccs: 'CCS plug',
  enterYours: 'Enter the price you saw', changeYours: 'Change your price', priceSeen: 'Price you saw', perKwhLong: 'per kWh', sessionLong: 'session fee, if any', perMinuteLong: 'per minute, if any', save: 'Save', cancel: 'Cancel', remove: 'Remove',
  saved: 'Saved on this phone.', removed: 'Removed.', notKept: 'This phone didn’t save that, so it only lasts until you close Dale.', typeLike: 'Type it in dollars, like 0.45.', needsKwh: 'Type the price per kWh too.', needsOne: 'Type a price per kWh or per minute.',
  session: (price: string) => `${price} session fee`, timeFees: 'Time fees possible', comesTo: (price: string, kwh: number, minutes: number) => `Comes to about ${price}/kWh for ${kwh} kWh in ${minutes} minutes`,
  youSaw: (day: string) => `You saw this ${day}`, sawOn: (price: string, day: string) => `You saw ${price} on ${day}`, listSays: (price: string) => `The list says ${price}`,
  maps: (address: string) => `${address}, in Google Maps`, send: 'Send to Tesla', sendTo: (place: string) => `Send to Tesla: ${place}`,
  read: (time: string) => `List updated ${time}, `, drives: 'Drives © ', osm: 'OpenStreetMap contributors', by: ' (ODbL), some by ', fix: 'Fix the map', logos: 'Logos belong to their companies.',
};
