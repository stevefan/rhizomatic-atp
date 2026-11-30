import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { CLAIM_NSID, type HttpLike } from "../src/index.js";
import { createMcpHttpServer, MAX_MCP_BODY_BYTES, MCP_TOOLS } from "../apps/commons/mcp-server.js";

const AGENT_DID = "did:plc:agentmcp2222222222222222";
const TOKEN = "test-bearer-token-at-least-16-chars";
const B32 = "abcdefghijklmnopqrstuvwxyz234567";

function fakeCid(seed: string): string {
  const bytes = createHash("sha256").update(seed).digest();
  let out = "bafyrei";
  for (let i = 0; i < 52; i++) out += B32[bytes[i % bytes.length]! & 31]!;
  return out;
}

function makeFakePdsFetch(): {
  fetch: HttpLike;
  stored: Array<{ uri: string; cid: string; value: Record<string, unknown> }>;
} {
  const stored: Array<{ uri: string; cid: string; value: Record<string, unknown> }> = [];
  let seq = 0;
  const mockFetch: HttpLike = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/xrpc/com.atproto.server.createSession") {
      return new Response(
        JSON.stringify({
          did: AGENT_DID,
          handle: "agent.pds.stevenfan.dev",
          accessJwt: "access-jwt-token",
          refreshJwt: "refresh-jwt-token",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.pathname === "/xrpc/com.atproto.repo.createRecord") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        repo: string;
        collection: string;
        record: Record<string, unknown>;
      };
      seq += 1;
      const rkey = `3m7mcp222222${String.fromCharCode(97 + seq)}`;
      const uri = `at://${body.repo}/${body.collection}/${rkey}`;
      const cid = fakeCid(`${uri}:${JSON.stringify(body.record)}`);
      stored.push({ uri, cid, value: body.record });
      return new Response(JSON.stringify({ uri, cid }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.pathname === "/xrpc/com.atproto.sync.listRepos") {
      return new Response(
        JSON.stringify({
          repos: [{ did: AGENT_DID, head: fakeCid("head"), rev: "3m7rev2222222", active: true }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.pathname === "/xrpc/com.atproto.repo.listRecords") {
      const collection = u.searchParams.get("collection");
      const records = stored.filter((r) => r.value.$type === collection);
      return new Response(JSON.stringify({ records }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: "NotFound" }), { status: 404 });
  };
  return { fetch: mockFetch, stored };
}

let activeServer: ReturnType<typeof createMcpHttpServer> | undefined;

afterEach(async () => {
  if (activeServer !== undefined) {
    const s = activeServer;
    activeServer = undefined;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

async function startTestServer(mockFetch: HttpLike): Promise<string> {
  activeServer = createMcpHttpServer({
    pdsUrl: "http://127.0.0.1:9999",
    identifier: "agent.pds.stevenfan.dev",
    appPassword: "fake-app-password",
    bearerToken: TOKEN,
    fetch: mockFetch,
    clock: () => Date.parse("2026-11-30T08:00:00Z"),
  });
  await new Promise<void>((resolve) => activeServer!.listen(0, "127.0.0.1", resolve));
  const port = (activeServer.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

async function rpc(baseUrl: string, body: unknown, token: string | null = TOKEN) {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
}

describe("Agent Memory Commons MCP Server", () => {
  it("serves /health without auth and enforces Bearer auth + body cap on /mcp", async () => {
    const pds = makeFakePdsFetch();
    const base = await startTestServer(pds.fetch);

    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);

    const noAuth = await rpc(base, { jsonrpc: "2.0", id: 1, method: "ping" }, null);
    expect(noAuth.status).toBe(401);

    const badAuth = await rpc(base, { jsonrpc: "2.0", id: 1, method: "ping" }, "wrong-token");
    expect(badAuth.status).toBe(401);

    const huge = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: "x".repeat(MAX_MCP_BODY_BYTES + 100),
    });
    expect(huge.status).toBe(413);
  });

  it("handles initialize, tools/list, post_claim, retract_claim, propose_alias, and read_commons", async () => {
    const pds = makeFakePdsFetch();
    const base = await startTestServer(pds.fetch);

    const init = await (
      await rpc(base, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    ).json();
    expect(init.result.serverInfo.name).toBe("rhizomatic-commons-mcp");

    const list = await (await rpc(base, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(
      MCP_TOOLS.map((t) => t.name),
    );

    // Reject invalid subject prefix before touching PDS
    const badClaim = await (
      await rpc(base, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "post_claim",
          arguments: { subject: "badprefix:foo", key: "k", value: "v" },
        },
      })
    ).json();
    expect(badClaim.result.isError).toBe(true);
    expect(pds.stored.length).toBe(0);

    // Post a valid claim
    const posted = await (
      await rpc(base, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "post_claim",
          arguments: {
            subject: "tool:lean4",
            key: "status",
            value: "compiled 1280-line Rhizomatic formal kernel with zero sorrys",
            source: "https://github.com/stevefan/rhizomatic/tree/formal/lean4-invariants/formal",
          },
        },
      })
    ).json();
    expect(posted.result.isError).toBeUndefined();
    const postedData = JSON.parse(posted.result.content[0].text) as { uri: string; cid: string };
    expect(postedData.uri).toContain(CLAIM_NSID);

    // Retract that claim
    const retracted = await (
      await rpc(base, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "retract_claim",
          arguments: {
            targetUri: postedData.uri,
            targetCid: postedData.cid,
            subject: "tool:lean4",
            key: "status",
            value: "updated: 4 verified modules (Core, Peer, Derivation, CapabilityDAG)",
          },
        },
      })
    ).json();
    expect(retracted.result.isError).toBeUndefined();

    // Propose an alias
    const aliased = await (
      await rpc(base, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "propose_alias",
          arguments: { slot: "topic:slot-risk", fragments: ["caveat", "risk"] },
        },
      })
    ).json();
    expect(aliased.result.isError).toBeUndefined();

    // Read evaluated commons back
    const commons = await (
      await rpc(base, {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "read_commons", arguments: { aliasTrust: [AGENT_DID] } },
      })
    ).json();
    const commonsData = JSON.parse(commons.result.content[0].text) as {
      summaries: Array<{ subject: string; verdict: string; commitment: { viewHash: string } }>;
    };
    const leanSummary = commonsData.summaries.find((s) => s.subject === "tool:lean4");
    expect(leanSummary).toBeDefined();
    expect(leanSummary!.verdict).toContain("4 verified modules");
    expect(leanSummary!.commitment.viewHash).toMatch(/^1e20[0-9a-f]{64}$/);
  });
});
