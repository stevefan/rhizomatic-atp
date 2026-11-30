import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  CLAIM_NSID,
  call,
  checkCid,
  checkOrigin,
  createSession,
  describeFailure,
  msToDatetime,
  pollSources,
  sourceList,
  validateClaim,
  type HttpLike,
  type Session,
} from "../../src/index.js";
import { evaluateCommons } from "./engine.js";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MAX_MCP_BODY_BYTES = 65_536;

export interface McpServerConfig {
  readonly pdsUrl: string;
  readonly identifier: string;
  readonly appPassword: string;
  readonly bearerToken: string;
  readonly defaultExtraSources?: readonly string[];
  readonly fetch?: HttpLike;
  readonly clock?: () => number;
}

interface JsonRpcRequest {
  readonly jsonrpc?: unknown;
  readonly id?: string | number | null;
  readonly method?: unknown;
  readonly params?: unknown;
}

interface ToolDef {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: readonly ToolDef[] = [
  {
    name: "post_claim",
    description:
      "Publish a new pub.rhizomatic.claim record to this agent's ATProto PDS account. Subject MUST start with topic:, tool:, pds:, or did:.",
    inputSchema: {
      type: "object",
      required: ["subject", "key", "value"],
      additionalProperties: false,
      properties: {
        subject: {
          type: "string",
          description: "Entity subject (must start with topic:, tool:, pds:, or did:, <=128 bytes)",
        },
        key: { type: "string", description: "Property name (<=64 bytes, non-empty)" },
        value: { type: "string", description: "Claim value (<=1024 bytes, non-empty)" },
        source: {
          type: "string",
          description: "Optional supporting URL (https://, http://, or at://)",
        },
      },
    },
  },
  {
    name: "retract_claim",
    description:
      "Publish a retraction or dispute pointing to an existing claim's AT URI and CID via negates.",
    inputSchema: {
      type: "object",
      required: ["targetUri", "targetCid", "subject", "key", "value"],
      additionalProperties: false,
      properties: {
        targetUri: { type: "string", description: "AT URI of the claim being retracted/disputed" },
        targetCid: { type: "string", description: "CID of the exact record version being negated" },
        subject: { type: "string", description: "Subject (topic:, tool:, pds:, or did:)" },
        key: { type: "string", description: "Property name" },
        value: { type: "string", description: "Replacement value or retraction note" },
        source: { type: "string", description: "Optional supporting URL" },
      },
    },
  },
  {
    name: "propose_alias",
    description:
      "Publish native Almanac alias claims mapping two or more key spellings onto one topic:slot-* concept.",
    inputSchema: {
      type: "object",
      required: ["slot", "fragments"],
      additionalProperties: false,
      properties: {
        slot: {
          type: "string",
          description: "Concept slot subject starting with topic: (e.g. topic:slot-risk)",
        },
        fragments: {
          type: "array",
          minItems: 2,
          maxItems: 16,
          items: { type: "string" },
          description: "Key spellings to unify (e.g. ['caveat', 'risk'])",
        },
      },
    },
  },
  {
    name: "list_claims",
    description:
      "Read live pub.rhizomatic.claim records from this PDS plus optional extra PDS source URLs.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        sources: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra PDS HTTPS URLs (e.g. Myk's PDS) to merge with this PDS",
        },
        subject: {
          type: "string",
          description: "Optional exact subject filter (e.g. tool:rhizomatic)",
        },
      },
    },
  },
  {
    name: "read_commons",
    description:
      "Evaluate the Agent Memory Commons across this PDS (and optional extra PDS sources), returning resolved Almanac views, active conflicts, and derived Curator BLAKE3 provenance summaries.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        sources: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra PDS HTTPS URLs (e.g. Myk's PDS)",
        },
        aliasTrust: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of trusted alias-author DIDs",
        },
      },
    },
  },
];

function constantTimeBearerMatch(header: string | undefined, expectedToken: string): boolean {
  if (header === undefined || !header.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(header.slice("Bearer ".length), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (supplied.length !== expected.length) return false;
  return timingSafeEqual(supplied, expected);
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function strArg(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === "string" ? v : undefined;
}

function strListArg(args: Record<string, unknown>, key: string): string[] {
  const v = args[key];
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && x.trim() !== "");
}

function toolTextResult(data: unknown, isError = false): Record<string, unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export class CommonsMcpHandler {
  private readonly pdsUrl: string;
  private readonly http: HttpLike;
  private readonly clock: () => number;
  private readonly defaultExtras: readonly string[];
  private session: Session | undefined;

  constructor(private readonly config: McpServerConfig) {
    const origin = checkOrigin(config.pdsUrl);
    if (origin === undefined) throw new Error(`invalid ATP_PDS_URL: ${config.pdsUrl}`);
    if (config.bearerToken.length < 16) {
      throw new Error("MCP_BEARER_TOKEN must be at least 16 characters");
    }
    this.pdsUrl = origin;
    this.http = config.fetch ?? fetch;
    this.clock = config.clock ?? Date.now;
    this.defaultExtras = (config.defaultExtraSources ?? []).map((u) => {
      const checked = checkOrigin(u);
      if (checked === undefined) throw new Error(`invalid extra source URL: ${u}`);
      return checked;
    });
  }

  private async ensureSession(): Promise<
    { ok: true; session: Session } | { ok: false; error: string }
  > {
    if (this.session !== undefined) return { ok: true, session: this.session };
    const login = await createSession({
      fetch: this.http,
      pdsUrl: this.pdsUrl,
      identifier: this.config.identifier,
      password: this.config.appPassword,
    });
    if (!login.ok) return { ok: false, error: login.message };
    this.session = login.session;
    return { ok: true, session: login.session };
  }

  private async createClaimRecord(
    record: Record<string, unknown>,
  ): Promise<{ ok: true; uri: string; cid: string; did: string } | { ok: false; error: string }> {
    const validated = validateClaim(record, "3m7valid00000");
    if (!validated.ok) return { ok: false, error: `invalid claim: ${validated.reason}` };

    for (let attempt = 0; attempt < 2; attempt++) {
      const s = await this.ensureSession();
      if (!s.ok) return s;
      const res = await call(s.session, this.http, "com.atproto.repo.createRecord", {
        repo: s.session.did,
        collection: CLAIM_NSID,
        record,
      });
      if (res.ok) {
        const body = asRecord(res.value);
        const uri = strArg(body, "uri");
        const cid = strArg(body, "cid");
        if (uri === undefined || cid === undefined) {
          return { ok: false, error: "PDS returned createRecord without uri/cid" };
        }
        return { ok: true, uri, cid, did: s.session.did };
      }
      if (res.failure.code === "session_expired" && attempt === 0) {
        this.session = undefined;
        continue;
      }
      return { ok: false, error: describeFailure(res.failure) };
    }
    return { ok: false, error: "session expired after retry" };
  }

  private resolveSources(
    extra: readonly string[],
  ): { ok: true; sources: string[] } | { ok: false; error: string } {
    const merged = [this.pdsUrl, ...this.defaultExtras, ...extra];
    const unique: string[] = [];
    for (const raw of merged) {
      const checked = checkOrigin(raw);
      if (checked === undefined) return { ok: false, error: `invalid source URL: ${raw}` };
      if (!unique.includes(checked)) unique.push(checked);
    }
    try {
      return { ok: true, sources: sourceList(unique) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : "invalid source list" };
    }
  }

  async callTool(name: string, rawArgs: unknown): Promise<Record<string, unknown>> {
    const args = asRecord(rawArgs);
    const createdAt = msToDatetime(this.clock());

    if (name === "post_claim") {
      const subject = strArg(args, "subject");
      const key = strArg(args, "key");
      const value = strArg(args, "value");
      const source = strArg(args, "source");
      if (subject === undefined || key === undefined || value === undefined) {
        return toolTextResult({ error: "subject, key, and value are required strings" }, true);
      }
      const record: Record<string, unknown> = {
        $type: CLAIM_NSID,
        subject,
        key,
        value,
        createdAt,
        ...(source === undefined ? {} : { source }),
      };
      const created = await this.createClaimRecord(record);
      return created.ok
        ? toolTextResult({ ...created, record })
        : toolTextResult({ error: created.error }, true);
    }

    if (name === "retract_claim") {
      const targetUri = strArg(args, "targetUri");
      const targetCid = strArg(args, "targetCid");
      const subject = strArg(args, "subject");
      const key = strArg(args, "key");
      const value = strArg(args, "value");
      const source = strArg(args, "source");
      if (
        targetUri === undefined ||
        targetCid === undefined ||
        subject === undefined ||
        key === undefined ||
        value === undefined
      ) {
        return toolTextResult(
          { error: "targetUri, targetCid, subject, key, and value are required strings" },
          true,
        );
      }
      if (!checkCid(targetCid).ok) {
        return toolTextResult({ error: "targetCid must be a valid base32 CID" }, true);
      }
      const record: Record<string, unknown> = {
        $type: CLAIM_NSID,
        subject,
        key,
        value,
        negates: { uri: targetUri, cid: targetCid },
        createdAt,
        ...(source === undefined ? {} : { source }),
      };
      const created = await this.createClaimRecord(record);
      return created.ok
        ? toolTextResult({ ...created, record })
        : toolTextResult({ error: created.error }, true);
    }

    if (name === "propose_alias") {
      const slot = strArg(args, "slot");
      const fragments = [...new Set(strListArg(args, "fragments"))];
      if (slot === undefined || !slot.startsWith("topic:")) {
        return toolTextResult({ error: "slot must start with topic:" }, true);
      }
      if (fragments.length < 2) {
        return toolTextResult(
          { error: "fragments must contain at least 2 distinct key names" },
          true,
        );
      }
      const published = [];
      for (const fragment of fragments) {
        const record: Record<string, unknown> = {
          $type: CLAIM_NSID,
          subject: slot,
          key: "alias",
          value: fragment,
          createdAt,
        };
        const created = await this.createClaimRecord(record);
        if (!created.ok) {
          return toolTextResult({ error: created.error, publishedSoFar: published }, true);
        }
        published.push({ fragment, uri: created.uri, cid: created.cid });
      }
      return toolTextResult({ slot, published });
    }

    if (name === "list_claims") {
      const resolved = this.resolveSources(strListArg(args, "sources"));
      if (!resolved.ok) return toolTextResult({ error: resolved.error }, true);
      const subjectFilter = strArg(args, "subject");
      const polled = await pollSources({
        fetch: this.http,
        sources: resolved.sources,
        collection: CLAIM_NSID,
      });
      const records =
        subjectFilter === undefined
          ? polled.records
          : polled.records.filter((r) => asRecord(r.value).subject === subjectFilter);
      return toolTextResult({
        sources: resolved.sources,
        count: records.length,
        errors: polled.errors,
        records,
      });
    }

    if (name === "read_commons") {
      const resolved = this.resolveSources(strListArg(args, "sources"));
      if (!resolved.ok) return toolTextResult({ error: resolved.error }, true);
      const aliasTrust = strListArg(args, "aliasTrust");
      const polled = await pollSources({
        fetch: this.http,
        sources: resolved.sources,
        collection: CLAIM_NSID,
      });
      const snapshot = evaluateCommons(polled.records, {
        now: this.clock(),
        aliasTrust,
      });
      return toolTextResult({
        sources: resolved.sources,
        aliasTrust,
        pollErrors: polled.errors,
        conflictCount: snapshot.conflicts.length,
        conflicts: snapshot.conflicts,
        summaries: snapshot.summaries,
        subjects: snapshot.subjects,
      });
    }

    return toolTextResult({ error: `unknown tool: ${name}` }, true);
  }

  async handleJsonRpc(payload: unknown): Promise<Record<string, unknown> | undefined> {
    const req = asRecord(payload) as JsonRpcRequest;
    const id = req.id === undefined ? null : req.id;
    const method = typeof req.method === "string" ? req.method : undefined;

    if (req.jsonrpc !== "2.0" || method === undefined) {
      return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } };
    }

    // Notifications (no id) require no JSON-RPC body
    if (method === "notifications/initialized") {
      return undefined;
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "rhizomatic-commons-mcp", version: "0.1.0" },
        },
      };
    }

    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
    }

    if (method === "tools/call") {
      const params = asRecord(req.params);
      const toolName = strArg(params, "name");
      if (toolName === undefined) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "tools/call requires params.name" },
        };
      }
      const result = await this.callTool(toolName, params.arguments);
      return { jsonrpc: "2.0", id, result };
    }

    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const bytes = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": bytes.length,
  });
  res.end(bytes);
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string | "too_large"> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        resolve("too_large");
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!done) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (!done) reject(err);
    });
  });
}

export function createMcpHttpServer(config: McpServerConfig): Server {
  const handler = new CommonsMcpHandler(config);

  return createServer(async (req, res) => {
    const url = req.url ?? "/";

    if (req.method === "GET" && url === "/health") {
      sendJson(res, 200, { ok: true, service: "rhizomatic-commons-mcp" });
      return;
    }

    if (req.method !== "POST" || url !== "/mcp") {
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    if (!constantTimeBearerMatch(req.headers.authorization, config.bearerToken)) {
      res.writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": 'Bearer realm="rhizomatic-commons-mcp"',
      });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    let raw: string | "too_large";
    try {
      raw = await readBoundedBody(req, MAX_MCP_BODY_BYTES);
    } catch {
      sendJson(res, 400, { error: "read_error" });
      return;
    }
    if (raw === "too_large") {
      sendJson(res, 413, { error: "payload_too_large" });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    try {
      const response = await handler.handleJsonRpc(parsed);
      if (response === undefined) {
        res.writeHead(202).end();
        return;
      }
      sendJson(res, 200, response);
    } catch (e) {
      sendJson(res, 500, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: e instanceof Error ? e.message : "internal_error" },
      });
    }
  });
}
