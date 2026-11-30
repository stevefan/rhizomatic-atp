import { CLAIM_NSID, pollSources, sourceList, type FetchedRecord } from "../../src/index.js";
import { parseArgs } from "../almanac/args.js";
import {
  CURATOR_DID,
  REVIEWER_DID,
  SCOUT_DID,
  curatorAliasRecords,
  reviewerRecords,
  scoutRecords,
  scoutRetractionRecord,
} from "./agents.js";
import { checkStaleness, evaluateCommons, resolveWithPolicy } from "./engine.js";

const DEFAULT_SOURCE = "https://pds.stevenfan.dev";

const LABELS: Record<string, string> = {
  "did:plc:tr7uxzko64kw6diexcuvgihg": "Steven (live PDS)",
  [SCOUT_DID]: "Scout (agent)",
  [REVIEWER_DID]: "Reviewer (agent)",
  [CURATOR_DID]: "Curator (derived/alias)",
};

const label = (did: string) => LABELS[did] ?? did;

const parsed = parseArgs(process.argv.slice(2), {
  values: [],
  switches: ["--no-live", "--no-aliases", "--json"],
  lists: ["--source"],
});
if (!parsed.ok) {
  process.stderr.write(`${parsed.reason}\n`);
  process.exit(2);
}

const noLive = "--no-live" in parsed.flags;
const trustAliases = !("--no-aliases" in parsed.flags);
const asJson = "--json" in parsed.flags;
const requestedSources = parsed.lists["--source"] ?? [DEFAULT_SOURCE];

let liveRecords: readonly FetchedRecord[] = [];
if (!noLive) {
  const sources = sourceList(requestedSources);
  const polled = await pollSources({ fetch, sources, collection: CLAIM_NSID });
  liveRecords = polled.records;
  for (const e of polled.errors) {
    process.stderr.write(`poll warning (${e.stage}) ${e.source ?? ""}: ${e.message}\n`);
  }
}

const scout = scoutRecords();
const reviewer = reviewerRecords();
const aliases = curatorAliasRecords();
const initialRecords: readonly FetchedRecord[] = [
  ...liveRecords,
  ...scout,
  ...reviewer,
  ...aliases,
];

const now = Date.now();
const aliasTrust = trustAliases ? [CURATOR_DID] : [];

// Phase 1: Evaluate before retraction
const before = evaluateCommons(initialRecords, {
  now,
  aliasTrust,
  curatorAuthor: CURATOR_DID,
});

// Phase 2: Scout retracts its hallucinated "v1.0 stable release" claim
const hallucination = scout[2]!;
const afterRecords: readonly FetchedRecord[] = [
  ...initialRecords,
  scoutRetractionRecord(hallucination),
];
const after = evaluateCommons(afterRecords, {
  now: now + 60_000,
  aliasTrust,
  curatorAuthor: CURATOR_DID,
});

// Check staleness of Phase 1 derived summaries against Phase 2 live delta IDs
const stalenessAfterRetraction = before.summaries.map((sum) =>
  checkStaleness(sum, after.liveDeltaIds),
);

if (asJson) {
  process.stdout.write(
    `${JSON.stringify(
      {
        liveRecordsCount: liveRecords.length,
        trustAliases,
        before,
        stalenessAfterRetraction,
        after,
      },
      null,
      2,
    )}\n`,
  );
  process.exit(0);
}

const out = (line = "") => process.stdout.write(`${line}\n`);

out("=".repeat(76));
out("AGENT MEMORY COMMONS — Live PDS + Multi-Agent Claims + Derived Curator");
out("=".repeat(76));
out(
  `Live PDS claims fetched : ${liveRecords.length} (${noLive ? "offline mode" : requestedSources.join(", ")})`,
);
out(
  `Local agent claims      : ${scout.length} Scout + ${reviewer.length} Reviewer + ${aliases.length} Curator aliases`,
);
out(
  `Curator alias trust     : ${trustAliases ? "ON (caveat <-> risk, status <-> verdict)" : "OFF"}`,
);

out("\n--- 1. Hallucination & Disagreement Radar (before retraction) ---");
if (before.conflicts.length === 0) {
  out("  No conflicts detected.");
} else {
  const rawMap = new Map(initialRecords.map((r) => [r.uri, r]));
  for (const c of before.conflicts) {
    out(`  [CONFLICT] ${c.subject} :: ${c.key} (spellings: ${c.spellings.join(" / ")})`);
    for (const item of c.competing) {
      out(
        `    - ${label(item.author)} ${item.sourced ? "[sourced]" : "[unsourced]"}: "${item.value}"`,
      );
    }
    const subj = before.subjects.find((s) => s.subject === c.subject);
    const kv = subj?.keys.find((k) => k.key === c.key);
    if (kv !== undefined) {
      const sourcedWinner = resolveWithPolicy(kv, "sourced-only", new Set(), rawMap)[0];
      if (sourcedWinner !== undefined) {
        out(
          `    => Policy [sourced-only] picks ${label(sourcedWinner.author)}: "${sourcedWinner.value}"`,
        );
      }
    }
  }
}

out("\n--- 2. Derived Curator Summaries (fixed-size BLAKE3 provenance commitments) ---");
for (const s of before.summaries) {
  out(`  ${s.subject}`);
  out(`    verdict    : ${s.verdict}`);
  out(`    commitment : ${s.commitment.viewHash} (${s.commitment.inputIds.length} input deltas)`);
}

out("\n--- 3. Live Retraction Shockwave (Scout retracts hallucinated 'v1.0 stable') ---");
for (const report of stalenessAfterRetraction) {
  const badge = report.fresh ? "FRESH (disjoint, unaffected)" : "STALE (input retracted!)";
  out(`  ${report.subject.padEnd(28)} -> ${badge}`);
  for (const reason of report.staleReasons) {
    out(`      reason: ${reason}`);
  }
}

out("\n--- 4. Recomputed Derived Curator Summary for tool:rhizomatic ---");
const recomputed = after.summaries.find((s) => s.subject === "tool:rhizomatic");
if (recomputed !== undefined) {
  const oldCommit = before.summaries.find((s) => s.subject === "tool:rhizomatic")?.commitment
    .viewHash;
  const freshCheck = checkStaleness(recomputed, after.liveDeltaIds);
  out(`  verdict        : ${recomputed.verdict}`);
  out(`  old commitment : ${oldCommit}`);
  out(`  new commitment : ${recomputed.commitment.viewHash}`);
  out(`  status         : ${freshCheck.fresh ? "FRESH" : "STALE"}`);
}
