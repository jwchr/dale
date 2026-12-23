// NJ Transit's printed gate rules for route 165 at Port Authority, copied from the owner-supplied timetable (D42).
// The live schedule from NJ Transit's feed carries no gates, so the app keeps this small copy to warn when the
// live board and the printed schedule disagree (D112). tests/unit/printed165Gates.test.ts keeps it equal to
// public/data/corridor.json, which scripts/build-timetable.mjs writes.
import type { PublishedGates } from '../domain/types';

/** True for the 165 and its lettered express services (165T, 165P, 165R, 165RF). */
export const is165 = (routeShortName: string | undefined) => /^165[A-Z]{0,2}$/.test(routeShortName ?? '');

export const PRINTED_165_GATES: PublishedGates = {
  "source": "NJ Transit printed timetable No. 165, 'Gate change effective March 15, 2025', Port Authority Bus Terminal departure information",
  "effective": "20250315",
  "rules": [
    {
      "service": "local",
      "dayTypes": [
        "weekday",
        "saturday",
        "sunday"
      ],
      "gate": "212",
      "door": "1",
      "fromMin": 360,
      "toMin": 1320
    },
    {
      "service": "local",
      "dayTypes": [
        "weekday",
        "saturday",
        "sunday"
      ],
      "gate": "325",
      "fromMin": 1321,
      "toMin": 60
    },
    {
      "service": "local",
      "dayTypes": [
        "weekday",
        "saturday",
        "sunday"
      ],
      "gate": "80",
      "fromMin": 61,
      "toMin": 359
    },
    {
      "service": "P",
      "dayTypes": [
        "weekday"
      ],
      "gate": "311"
    },
    {
      "service": "R",
      "dayTypes": [
        "weekday"
      ],
      "gate": "312"
    },
    {
      "service": "RF",
      "dayTypes": [
        "weekday"
      ],
      "gate": "312"
    },
    {
      "service": "T",
      "dayTypes": [
        "weekday",
        "saturday"
      ],
      "gate": "310",
      "fromMin": 360,
      "toMin": 1320
    },
    {
      "service": "T",
      "dayTypes": [
        "weekday",
        "saturday"
      ],
      "gate": "324",
      "fromMin": 1321,
      "toMin": 60
    }
  ]
};
