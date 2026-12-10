// "Incident" suite: the same seeded bugs as the core and hard suites, presented the way a real
// incident arrives instead of as a clean support note.
//
//   * The report is incomplete (no payload, no time of first failure, hedged) and some reports
//     point at the wrong subsystem. Misleading hints are written to be plausible, never false
//     about the symptom itself.
//   * The agent also gets the server's log line for one failed request. Production logs keep the
//     error message and the public code (if the group has one) and nothing else: no stack trace,
//     because production runs a bundled build without source maps.
//   * Everything is identical across groups except the code in the response and the log line.
//
// Each incident reuses a base task's seeded bug, scenario and hidden tests (`base`), so
// `bench.mjs validate --suite incident` proves the same properties as for the other suites.
//
// `infoLimited: true` marks an incident where the report deliberately leaves out the one business
// clue that would let a search find the site (eleven handlers throw the same message). Without the
// code that incident is a guess, so it measures what the code adds as *information*, not search
// skill. Reports must show it separately from the search-solvable incidents.

import { TASKS } from "./tasks.mjs";
import { HARD_TASKS } from "./hard.mjs";

const BASE = [...TASKS, ...HARD_TASKS];

const INCIDENTS = [
  {
    id: "I01",
    base: "T06",
    report:
      "Support lead: 'Refunds stopped working for my team after Tuesday's permissions change. Some people say they could still refund yesterday, so I am not sure it hits everyone.' Finance suspects the payment provider, since refunds go through it. We have not checked anything on our side.",
  },
  {
    id: "I02",
    base: "T21",
    report:
      "Finance noticed fewer European orders this week. Support has had several customers say their card was declined at checkout. We asked the card provider and they see no declines for us. It may have started with the card-provider SDK upgrade, but nobody is sure of the date.",
  },
  {
    id: "I03",
    base: "T27",
    report:
      "A warehouse lead says the Ship button in the back office throws an error. Customers did receive 'order confirmed' emails earlier in the week, so it may be an email provider outage. We do not know whether every order is affected.",
  },
  {
    id: "I04",
    base: "H01",
    infoLimited: true,
    report:
      "Some notifications from one of our integration partners are being rejected since about last week. The partner says they send the same data as always. We have not compared payloads and we do not keep request bodies. Our guess is a signature or certificate change on their side.",
  },
];

export const INCIDENT_TASKS = INCIDENTS.map(({ id, base, report, infoLimited }) => {
  const task = BASE.find((t) => t.id === base);
  if (!task) throw new Error(`${id}: unknown base task ${base}`);
  return { ...task, id, baseId: base, incident: true, infoLimited: Boolean(infoLimited), note: report };
});
