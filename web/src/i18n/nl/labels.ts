import type { Messages } from "../en/index.ts";

export const labels = {
  status: { pending: "wachtend", running: "bezig", done: "klaar", errored: "mislukt", cancelled: "geannuleerd" },
  verdict: { pass: "geslaagd", fail: "niet geslaagd", "n/a": "n.v.t." },
  critical: "kritiek",
} satisfies Messages["labels"];
