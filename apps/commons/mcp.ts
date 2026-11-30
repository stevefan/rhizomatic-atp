import { parseArgs } from "../almanac/args.js";
import { readCredentials } from "../almanac/env.js";
import { createMcpHttpServer } from "./mcp-server.js";

const parsed = parseArgs(process.argv.slice(2), {
  values: ["--env", "--host", "--port"],
  switches: [],
  lists: ["--extra-source"],
});
if (!parsed.ok) {
  process.stderr.write(`${parsed.reason}\n`);
  process.exit(2);
}

let pdsUrl = process.env.ATP_PDS_URL;
let identifier = process.env.ATP_IDENTIFIER;
let appPassword = process.env.ATP_APP_PASSWORD;

if (parsed.flags["--env"] !== undefined) {
  const checked = readCredentials(parsed.flags["--env"]);
  if (!checked.ok) {
    process.stderr.write(`refused: ${checked.code}\n`);
    process.exit(2);
  }
  pdsUrl = checked.value.pdsUrl;
  identifier = checked.value.identifier;
  appPassword = checked.value.password;
}

const bearerToken = process.env.MCP_BEARER_TOKEN;
if (!pdsUrl || !identifier || !appPassword || !bearerToken) {
  process.stderr.write(
    "missing required config: ATP_PDS_URL, ATP_IDENTIFIER, ATP_APP_PASSWORD, and MCP_BEARER_TOKEN\n",
  );
  process.exit(2);
}

const host = parsed.flags["--host"] ?? process.env.MCP_HOST ?? "127.0.0.1";
const port = Number(parsed.flags["--port"] ?? process.env.MCP_PORT ?? "3100");
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  process.stderr.write("MCP_PORT must be 1..65535\n");
  process.exit(2);
}

const envExtras = (process.env.COMMONS_EXTRA_SOURCES ?? "")
  .split(/[\s,]+/)
  .map((s) => s.trim())
  .filter((s) => s !== "");
const defaultExtraSources = [...envExtras, ...(parsed.lists["--extra-source"] ?? [])];

const server = createMcpHttpServer({
  pdsUrl,
  identifier,
  appPassword,
  bearerToken,
  defaultExtraSources,
});

server.listen(port, host, () => {
  process.stdout.write(
    `${new Date().toISOString()} rhizomatic-commons-mcp listening on http://${host}:${port}/mcp (pds=${pdsUrl}, id=${identifier})\n`,
  );
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, () => {
    server.close(() => process.exit(0));
  });
}
