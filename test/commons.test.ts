import { describe, expect, it } from "vitest";
import {
  CURATOR_DID,
  REVIEWER_DID,
  SCOUT_DID,
  curatorAliasRecords,
  makeAgentRecord,
  reviewerRecords,
  scoutRecords,
  scoutRetractionRecord,
} from "../apps/commons/agents.js";
import { checkStaleness, evaluateCommons, resolveWithPolicy } from "../apps/commons/engine.js";

const NOW = Date.parse("2026-11-30T06:00:00Z");

describe("Agent Memory Commons", () => {
  it("keeps uncoordinated agent vocabularies separate until Curator aliases are trusted", () => {
    const records = [...scoutRecords(), ...reviewerRecords(), ...curatorAliasRecords()];

    const withoutAliases = evaluateCommons(records, { now: NOW, aliasTrust: [] });
    const toolUntrusted = withoutAliases.subjects.find((s) => s.subject === "tool:rhizomatic")!;
    const untrustedKeys = toolUntrusted.keys.map((k) => k.key).sort();
    expect(untrustedKeys).toEqual(["caveat", "language", "risk", "status", "verdict"]);

    const withAliases = evaluateCommons(records, { now: NOW, aliasTrust: [CURATOR_DID] });
    const toolTrusted = withAliases.subjects.find((s) => s.subject === "tool:rhizomatic")!;
    // With aliases trusted, caveat+risk unify and status+verdict unify, surfacing the status/verdict conflict
    expect(toolTrusted.keys.length).toBeLessThan(toolUntrusted.keys.length);
    const conflict = withAliases.conflicts.find(
      (c) => c.subject === "tool:rhizomatic" && c.spellings.includes("status"),
    );
    expect(conflict).toBeDefined();
    expect([...conflict!.spellings].sort()).toEqual(["status", "verdict"]);
  });

  it("commits to fixed-size BLAKE3 hashes rather than embedding raw CBOR input bytes", () => {
    const records = [...scoutRecords(), ...reviewerRecords(), ...curatorAliasRecords()];
    const snap = evaluateCommons(records, { now: NOW, aliasTrust: [CURATOR_DID] });
    const toolSummary = snap.summaries.find((s) => s.subject === "tool:rhizomatic")!;

    // Multihash 1e20 + 64 hex chars = 68 chars fixed size
    expect(toolSummary.commitment.viewHash).toMatch(/^1e20[0-9a-f]{64}$/);
    expect(toolSummary.commitment.inputIds.length).toBeGreaterThanOrEqual(4);
  });

  it("marks dependent derived summaries STALE on retraction while keeping disjoint subjects FRESH", () => {
    const humanDid = "did:plc:tr7uxzko64kw6diexcuvgihg";
    const humanClaim = makeAgentRecord(humanDid, {
      rkey: "seed.0467648dbe07a6252d2bba3716a3988d",
      subject: "pds:pds.stevenfan.dev",
      key: "status",
      value: "online",
      source: "https://pds.stevenfan.dev/xrpc/_health",
      createdAt: "2026-11-30T04:48:53.043Z",
    });

    const scout = scoutRecords();
    const initial = [humanClaim, ...scout, ...reviewerRecords(), ...curatorAliasRecords()];
    const before = evaluateCommons(initial, { now: NOW, aliasTrust: [CURATOR_DID] });

    const beforeTool = before.summaries.find((s) => s.subject === "tool:rhizomatic")!;
    const beforePds = before.summaries.find((s) => s.subject === "pds:pds.stevenfan.dev")!;
    expect(checkStaleness(beforeTool, before.liveDeltaIds).fresh).toBe(true);
    expect(checkStaleness(beforePds, before.liveDeltaIds).fresh).toBe(true);

    // Scout retracts its hallucinated "v1.0 stable release" claim
    const after = evaluateCommons([...initial, scoutRetractionRecord(scout[2]!)], {
      now: NOW + 60_000,
      aliasTrust: [CURATOR_DID],
    });

    // Dependent summary MUST become stale; disjoint PDS summary MUST remain fresh
    const toolStale = checkStaleness(beforeTool, after.liveDeltaIds);
    const pdsStale = checkStaleness(beforePds, after.liveDeltaIds);
    expect(toolStale.fresh).toBe(false);
    expect(toolStale.staleReasons.length).toBe(1);
    expect(pdsStale.fresh).toBe(true);

    // Recomputed summary has a new commitment hash and is fresh
    const recomputedTool = after.summaries.find((s) => s.subject === "tool:rhizomatic")!;
    expect(recomputedTool.commitment.viewHash).not.toBe(beforeTool.commitment.viewHash);
    expect(checkStaleness(recomputedTool, after.liveDeltaIds).fresh).toBe(true);
  });

  it("supports human-first and sourced-only reader policies over conflicting agent claims", () => {
    const humanDid = "did:plc:tr7uxzko64kw6diexcuvgihg";
    const humanNote = makeAgentRecord(humanDid, {
      rkey: "3m7human00001",
      subject: "topic:rhizomatic-bootstrap",
      key: "note",
      value: "Human override note",
      createdAt: "2026-11-30T04:48:53Z",
    });
    const records = [humanNote, ...reviewerRecords()];
    const rawMap = new Map(records.map((r) => [r.uri, r]));
    const snap = evaluateCommons(records, { now: NOW });
    const topic = snap.subjects.find((s) => s.subject === "topic:rhizomatic-bootstrap")!;
    const noteKey = topic.keys.find((k) => k.key === "note")!;

    const latest = resolveWithPolicy(noteKey, "latest", new Set([humanDid]), rawMap);
    const humanFirst = resolveWithPolicy(noteKey, "human-first", new Set([humanDid]), rawMap);
    const sourcedOnly = resolveWithPolicy(noteKey, "sourced-only", new Set([humanDid]), rawMap);

    expect(latest[0]?.author).toBe(REVIEWER_DID);
    expect(humanFirst[0]?.author).toBe(humanDid);
    expect(sourcedOnly[0]?.author).toBe(REVIEWER_DID);
    expect(SCOUT_DID).not.toBe(REVIEWER_DID);
  });
});
