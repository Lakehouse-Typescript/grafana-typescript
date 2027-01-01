#!/usr/bin/env node
import { createRequire } from "node:module";
import { parseArgs } from "node:util";

const invokedName = process.argv[1]?.split(/[\\/]/).pop();
const cliName = invokedName === "grafana-ts" || invokedName === "grafana-typescript"
  ? invokedName
  : "grafana";

const usage = `Usage: ${cliName} [options]

Starts the server. Configure it with GRAFANA_TYPESCRIPT_* environment variables, which the README lists.

Options:
  -h, --help     Show this help
  -v, --version  Print the installed version

Example:
  GRAFANA_TYPESCRIPT_HOST=127.0.0.1 GRAFANA_TYPESCRIPT_PORT=3001 ${cliName}
`;

async function run(): Promise<void> {
  const { startGrafanaServer } = await import("./server.js");
  const app = await startGrafanaServer();
  let closing = false;

  const close = (): void => {
    if (closing) {
      return;
    }

    closing = true;
    void app.close().catch((error: unknown) => {
      console.error("Grafana TypeScript shutdown failed", error);
      process.exitCode = 1;
    });
  };

  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  const address = app.server.address();
  const listeningAddress =
    typeof address === "string"
      ? address
      : address
        ? `http://${address.address}:${address.port}`
        : "an active server socket";
  console.info(`Grafana TypeScript listening on ${listeningAddress}`);
}

function readOptions(): { help?: boolean | undefined; version?: boolean | undefined } | null {
  try {
    return parseArgs({
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    }).values;
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${usage}`);
    return null;
  }
}

const options = readOptions();
if (!options) {
  process.exitCode = 1;
} else if (options.help) {
  process.stdout.write(usage);
} else if (options.version) {
  const { version } = createRequire(import.meta.url)("../package.json") as { version: string };
  console.info(version);
} else {
  void run().catch((error: unknown) => {
    console.error("Grafana TypeScript failed to start", error);
    process.exitCode = 1;
  });
}
