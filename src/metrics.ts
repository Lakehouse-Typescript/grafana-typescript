import { createServer } from "node:http";
import type { FastifyInstance } from "fastify";

export async function listenMetrics(app: FastifyInstance, port: number) {
  let requests = 0;
  let seconds = 0;
  let failures = 0;
  app.addHook("onResponse", async (request, reply) => {
    requests++;
    seconds += reply.elapsedTime / 1000;
    const path = request.routeOptions.url;
    if (reply.statusCode >= 400 && (path === "/api/ds/query" || path?.startsWith("/api/datasources/"))) {
      failures++;
    }
  });
  const server = createServer((request, response) => {
    if (request.method !== "GET" || request.url !== "/metrics") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/plain; version=0.0.4" }).end([
      "# TYPE grafana_http_request_duration_seconds summary",
      "grafana_http_request_duration_seconds_count " + requests,
      "grafana_http_request_duration_seconds_sum " + seconds,
      "# TYPE grafana_datasource_request_failures_total counter",
      "grafana_datasource_request_failures_total " + failures,
      "",
    ].join("\n"));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  app.addHook("onClose", async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing metrics address");
  return address.port;
}
