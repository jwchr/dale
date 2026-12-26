// US Census Bureau TIGERweb county subdivisions, read Dec 25, 2026 (public domain)
const towns = new Set([
  // Bergen. Washington is shared with other counties, so it is left out.
  'Allendale', 'Alpine', 'Bergenfield', 'Bogota', 'Carlstadt', 'Cliffside Park', 'Closter', 'Cresskill',
  'Demarest', 'Dumont', 'East Rutherford', 'Edgewater', 'Elmwood Park', 'Emerson', 'Englewood Cliffs',
  'Englewood', 'Fair Lawn', 'Fairview', 'Fort Lee', 'Franklin Lakes', 'Garfield', 'Glen Rock', 'Hackensack',
  'Harrington Park', 'Hasbrouck Heights', 'Haworth', 'Hillsdale', 'Ho-Ho-Kus', 'Leonia', 'Little Ferry',
  'Lodi', 'Lyndhurst', 'Mahwah', 'Maywood', 'Midland Park', 'Montvale', 'Moonachie', 'New Milford',
  'North Arlington', 'Northvale', 'Norwood', 'Oakland', 'Old Tappan', 'Oradell', 'Palisades Park', 'Paramus',
  'Park Ridge', 'Ramsey', 'Ridgefield Park', 'Ridgefield', 'Ridgewood', 'River Edge', 'River Vale',
  'Rochelle Park', 'Rockleigh', 'Rutherford', 'Saddle Brook', 'Saddle River', 'South Hackensack', 'Teaneck',
  'Tenafly', 'Teterboro', 'Upper Saddle River', 'Waldwick', 'Wallington', 'Westwood', 'Wood-Ridge',
  'Woodcliff Lake', 'Wyckoff',
  // Essex
  'Belleville', 'Bloomfield', 'Caldwell', 'Cedar Grove', 'City of Orange', 'Orange', 'East Orange',
  'Essex Fells', 'Fairfield', 'Glen Ridge', 'Irvington', 'Livingston', 'Maplewood', 'Millburn', 'Montclair',
  'Newark', 'North Caldwell', 'Nutley', 'Roseland', 'South Orange', 'Verona', 'West Caldwell', 'West Orange',
  // Hudson
  'Bayonne', 'East Newark', 'Guttenberg', 'Harrison', 'Hoboken', 'Jersey City', 'Kearny', 'North Bergen',
  'Secaucus', 'Union City', 'Weehawken', 'West New York',
  // Passaic
  'Bloomingdale', 'Clifton', 'Haledon', 'Hawthorne', 'Little Falls', 'North Haledon', 'Passaic', 'Paterson',
  'Pompton Lakes', 'Prospect Park', 'Ringwood', 'Totowa', 'Wanaque', 'Wayne', 'West Milford', 'Woodland Park',
].map(name => name.toLowerCase()));

export function isCommuteTown(name: string): boolean {
  const normalized = name.trim().toLowerCase().replace(/\s+/g, ' ');
  // The Town of Harrison is in Hudson County. Harrison Township is in Gloucester County.
  if (/^harrison (?:twp\.?|township)$/.test(normalized)) return false;
  return towns.has(normalized.replace(/^city of /, '').replace(/ (?:twp\.?|township|boro\.?|borough|city of)$/, ''));
}
