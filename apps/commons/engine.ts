import { contentAddress, viewCanonicalHex, type View } from "@bombadil/rhizomatic";
import { AtReader, type FetchedRecord } from "../../src/index.js";
import { almanac, type ClaimLine, type KeyView, type SubjectView } from "../almanac/almanac.js";

/**
 * A fixed-size BLAKE3 provenance commitment (matching Lean 4 `Derivation.InputCommitment`).
 * Commits to the exact input delta IDs and canonical view hash WITHOUT embedding raw input bytes.
 */
export interface InputCommitment {
  readonly viewHash: string;
  readonly inputIds: readonly string[];
}

export interface DerivedSummary {
  readonly subject: string;
  readonly fnHash: string;
  readonly author: string;
  readonly commitment: InputCommitment;
  readonly verdict: string;
  readonly conflictCount: number;
  readonly sourcedCount: number;
  readonly totalClaims: number;
}

export interface StalenessReport {
  readonly subject: string;
  readonly fresh: boolean;
  readonly staleReasons: readonly string[];
}

export interface ConflictAlert {
  readonly subject: string;
  readonly key: string;
  readonly spellings: readonly string[];
  readonly competing: readonly {
    readonly author: string;
    readonly value: string;
    readonly uri: string;
    readonly sourced: boolean;
  }[];
}

export interface CommonsSnapshot {
  readonly subjects: readonly SubjectView[];
  readonly conflicts: readonly ConflictAlert[];
  readonly summaries: readonly DerivedSummary[];
  readonly liveDeltaIds: ReadonlySet<string>;
}

export const CURATOR_FN_HASH = "fn:commons_curator_v1";

function hashUtf8(text: string): string {
  return contentAddress(new TextEncoder().encode(text));
}

function liveClaimsOf(subject: SubjectView): readonly ClaimLine[] {
  return subject.keys.flatMap((k) => k.claims.filter((c) => !c.retracted && c.source === "live"));
}

function isSourced(claim: ClaimLine, rawByUri: ReadonlyMap<string, FetchedRecord>): boolean {
  const rec = rawByUri.get(claim.uri);
  const val = rec?.value as Record<string, unknown> | undefined;
  return typeof val?.source === "string" && val.source.length > 0;
}

/**
 * Pure derived Curator function:
 * - Reads one resolved `SubjectView` from the Rhizomatic Almanac evaluator.
 * - Produces a compact synthesis + a fixed-size BLAKE3 `InputCommitment` over the surviving
 *   input delta IDs (never leaking raw input bytes inside provenance).
 */
export function deriveSummary(
  subjectView: SubjectView,
  curatorAuthor: string,
  rawByUri: ReadonlyMap<string, FetchedRecord>,
): DerivedSummary {
  const live = liveClaimsOf(subjectView);
  const inputIds = [...new Set(live.map((c) => c.delta))].sort();
  const conflictKeys = subjectView.keys.filter((k) => k.conflict);
  const sourcedCount = live.filter((c) => isSourced(c, rawByUri)).length;

  const canonicalSummaryView: View = {
    subject: subjectView.subject,
    inputs: inputIds,
    keys: subjectView.keys.map((k) => `${k.key}=${k.latest?.value ?? ""}`),
  };
  const viewHash = hashUtf8(viewCanonicalHex(canonicalSummaryView));

  const parts = subjectView.keys
    .map((k: KeyView) => {
      const answer = k.latest?.value ?? "(retracted)";
      return k.conflict ? `${k.key}: [CONFLICT: ${k.keepAll.length} views]` : `${k.key}: ${answer}`;
    })
    .join(" | ");

  const verdict =
    conflictKeys.length > 0
      ? `Needs review (${conflictKeys.length} conflict${conflictKeys.length === 1 ? "" : "s"}) — ${parts}`
      : `Consensus (${live.length} claim${live.length === 1 ? "" : "s"}, ${sourcedCount} sourced) — ${parts}`;

  return {
    subject: subjectView.subject,
    fnHash: CURATOR_FN_HASH,
    author: curatorAuthor,
    commitment: { viewHash, inputIds },
    verdict,
    conflictCount: conflictKeys.length,
    sourcedCount,
    totalClaims: live.length,
  };
}

/**
 * Implements our Lean 4 `Fresh`/`Stale` predicate (`Rhizomatic.Derivation.Stale`):
 * A derived summary is `fresh` iff EVERY input delta ID in `commitment.inputIds` is still live.
 * Any retracted or erased input immediately marks the summary `stale` and names the exact IDs.
 */
export function checkStaleness(
  summary: DerivedSummary,
  liveDeltaIds: ReadonlySet<string>,
): StalenessReport {
  const missing = summary.commitment.inputIds.filter((id) => !liveDeltaIds.has(id));
  return {
    subject: summary.subject,
    fresh: missing.length === 0,
    staleReasons: missing.map((id) => `input delta no longer live: ${id}`),
  };
}

/**
 * Evaluate the full Agent Memory Commons over any set of ATProto `pub.rhizomatic.claim` records
 * (live PDS records + local agent records merged by set union).
 */
export function evaluateCommons(
  records: readonly FetchedRecord[],
  options: {
    readonly now: number;
    readonly aliasTrust?: readonly string[];
    readonly curatorAuthor?: string;
  },
): CommonsSnapshot {
  const reader = new AtReader();
  reader.observe(records, { complete: true });

  const rawByUri = new Map<string, FetchedRecord>();
  for (const r of records) rawByUri.set(r.uri, r);

  const subjects = almanac(reader, {
    now: options.now,
    ...(options.aliasTrust === undefined ? {} : { aliasTrust: options.aliasTrust }),
  });

  const liveDeltaIds = new Set<string>();
  const conflicts: ConflictAlert[] = [];
  const curatorAuthor = options.curatorAuthor ?? "did:plc:agent-curator";

  for (const s of subjects) {
    for (const c of liveClaimsOf(s)) liveDeltaIds.add(c.delta);
    for (const k of s.keys) {
      if (!k.conflict) continue;
      const liveForKey = k.claims.filter((c) => !c.retracted && c.source === "live");
      conflicts.push({
        subject: s.subject,
        key: k.key,
        spellings: k.spellings,
        competing: liveForKey.map((c) => ({
          author: c.author,
          value: c.value,
          uri: c.uri,
          sourced: isSourced(c, rawByUri),
        })),
      });
    }
  }

  const summaries = subjects
    .filter((s) => !s.subject.startsWith("topic:slot-"))
    .map((s) => deriveSummary(s, curatorAuthor, rawByUri));

  return { subjects, conflicts, summaries, liveDeltaIds };
}

/**
 * Reader policy helper: resolve a key under `human-first`, `sourced-only`, `latest`, or `keep-all`.
 */
export function resolveWithPolicy(
  keyView: KeyView,
  policy: "human-first" | "sourced-only" | "latest" | "keep-all",
  humanDids: ReadonlySet<string>,
  rawByUri: ReadonlyMap<string, FetchedRecord>,
): readonly { readonly author: string; readonly value: string; readonly uri: string }[] {
  const live = keyView.claims
    .filter((c) => !c.retracted && c.source === "live")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.uri.localeCompare(b.uri));

  if (policy === "keep-all") {
    return live.map((c) => ({ author: c.author, value: c.value, uri: c.uri }));
  }
  if (policy === "latest") {
    return live.slice(0, 1).map((c) => ({ author: c.author, value: c.value, uri: c.uri }));
  }
  if (policy === "human-first") {
    const human = live.filter((c) => humanDids.has(c.author));
    const chosen = human.length > 0 ? human[0] : live[0];
    return chosen === undefined
      ? []
      : [{ author: chosen.author, value: chosen.value, uri: chosen.uri }];
  }
  const sourced = live.filter((c) => isSourced(c, rawByUri));
  const chosen = sourced[0];
  return chosen === undefined
    ? []
    : [{ author: chosen.author, value: chosen.value, uri: chosen.uri }];
}
