import { createHash } from "node:crypto";
import { CLAIM_NSID, type FetchedRecord } from "../../src/index.js";

export const SCOUT_DID = "did:plc:agentscout22222222222222";
export const REVIEWER_DID = "did:plc:agentreviewer22222222222";
export const CURATOR_DID = "did:plc:agentcurator222222222222";

export interface AgentClaimInput {
  readonly rkey: string;
  readonly subject: string;
  readonly key: string;
  readonly value: string;
  readonly source?: string;
  readonly negates?: { readonly uri: string; readonly cid: string };
  readonly createdAt: string;
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";

function deterministicCid(did: string, input: AgentClaimInput): string {
  const bytes = createHash("sha256")
    .update(JSON.stringify([did, input]))
    .digest();
  let out = "bafyrei";
  for (let i = 0; i < 52; i++) {
    out += B32[bytes[i % bytes.length]! & 31]!;
  }
  return out;
}

export function makeAgentRecord(did: string, input: AgentClaimInput): FetchedRecord {
  const uri = `at://${did}/${CLAIM_NSID}/${input.rkey}`;
  const cid = deterministicCid(did, input);
  const value: Record<string, unknown> = {
    $type: CLAIM_NSID,
    subject: input.subject,
    key: input.key,
    value: input.value,
    createdAt: input.createdAt,
  };
  if (input.source !== undefined) value.source = input.source;
  if (input.negates !== undefined) value.negates = input.negates;
  return { uri, cid, value };
}

/**
 * Scout agent: inspects repositories and emits structured observations using its OWN vocabulary
 * (`language`, `status`, `caveat`).
 */
export function scoutRecords(): readonly FetchedRecord[] {
  return [
    makeAgentRecord(SCOUT_DID, {
      rkey: "3m7scout00001",
      subject: "tool:rhizomatic",
      key: "language",
      value: "TypeScript + Rust (L0-L4 parity), Elixir + Haskell (L0)",
      source: "https://github.com/bombadil-labs/rhizomatic",
      createdAt: "2026-11-30T05:00:00Z",
    }),
    makeAgentRecord(SCOUT_DID, {
      rkey: "3m7scout00002",
      subject: "tool:rhizomatic",
      key: "caveat",
      value: "derivation.ts currently embeds full unhashed HView CBOR hex in derived.from",
      source:
        "https://github.com/stevefan/rhizomatic/blob/main/implementations/ts/src/derivation/derivation.ts",
      createdAt: "2026-11-30T05:01:00Z",
    }),
    // Intentional hallucination / stale claim that Scout will later retract:
    makeAgentRecord(SCOUT_DID, {
      rkey: "3m7scout00003",
      subject: "tool:rhizomatic",
      key: "status",
      value: "v1.0 stable release on npm",
      createdAt: "2026-11-30T05:02:00Z",
    }),
  ];
}

/**
 * Reviewer agent: audits architecture using a DIFFERENT uncoordinated vocabulary
 * (`risk` instead of `caveat`, `verdict` instead of `status`) — never coordinated with Scout.
 */
export function reviewerRecords(): readonly FetchedRecord[] {
  return [
    makeAgentRecord(REVIEWER_DID, {
      rkey: "3m7revw000001",
      subject: "tool:rhizomatic",
      key: "risk",
      value: "naive entity-only lenses silently drop targetDelta negations without closure",
      source: "https://github.com/stevefan/rhizomatic/tree/formal/lean4-invariants/formal",
      createdAt: "2026-11-30T05:03:00Z",
    }),
    makeAgentRecord(REVIEWER_DID, {
      rkey: "3m7revw000002",
      subject: "tool:rhizomatic",
      key: "verdict",
      value: "pre-1.0 (0.11.0-next.12); core algebra solid, Step 7 pub/sub still open",
      source: "https://github.com/bombadil-labs/rhizomatic/blob/main/CHANGELOG.md",
      createdAt: "2026-11-30T05:04:00Z",
    }),
    makeAgentRecord(REVIEWER_DID, {
      rkey: "3m7revw000003",
      subject: "topic:rhizomatic-bootstrap",
      key: "note",
      value: "Reviewer verified pds.stevenfan.dev CORS + live pub.rhizomatic.claim polling.",
      source: "https://pds.stevenfan.dev/xrpc/_health",
      createdAt: "2026-11-30T05:05:00Z",
    }),
  ];
}

/**
 * Curator agent alias claims (using rhizomatic-atp's native `topic:slot-*` `alias` convention):
 * Maps Scout's (`caveat`, `status`) and Reviewer's (`risk`, `verdict`) onto shared concept slots
 * WITHOUT modifying either agent's records.
 */
export function curatorAliasRecords(): readonly FetchedRecord[] {
  return [
    makeAgentRecord(CURATOR_DID, {
      rkey: "3m7cur0000001",
      subject: "topic:slot-risk",
      key: "alias",
      value: "caveat",
      createdAt: "2026-11-30T05:06:00Z",
    }),
    makeAgentRecord(CURATOR_DID, {
      rkey: "3m7cur0000002",
      subject: "topic:slot-risk",
      key: "alias",
      value: "risk",
      createdAt: "2026-11-30T05:06:01Z",
    }),
    makeAgentRecord(CURATOR_DID, {
      rkey: "3m7cur0000003",
      subject: "topic:slot-status",
      key: "alias",
      value: "status",
      createdAt: "2026-11-30T05:06:02Z",
    }),
    makeAgentRecord(CURATOR_DID, {
      rkey: "3m7cur0000004",
      subject: "topic:slot-status",
      key: "alias",
      value: "verdict",
      createdAt: "2026-11-30T05:06:03Z",
    }),
  ];
}

/**
 * Retraction record: Scout withdraws its hallucinated "v1.0 stable release" claim via `negates`.
 */
export function scoutRetractionRecord(hallucinated: FetchedRecord): FetchedRecord {
  return makeAgentRecord(SCOUT_DID, {
    rkey: "3m7scout00004",
    subject: "tool:rhizomatic",
    key: "status",
    value: "corrected: pre-1.0 (0.11.0-next.12 on npm next tag)",
    source: "https://github.com/bombadil-labs/rhizomatic/blob/main/implementations/ts/package.json",
    negates: { uri: hallucinated.uri, cid: hallucinated.cid },
    createdAt: "2026-11-30T05:10:00Z",
  });
}
