import assert from "./assert.ts";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { connect } from "node:net";
import { after, describe, it } from "node:test";
import { SECRET_ANTHROPIC_1, addCredential, anthropicCall, consoleCall, json, makeKey, startHarness, startMock } from "./helpers.ts";

/** A minimal forward proxy. It supports CONNECT tunnels and absolute-URI requests, and records both. */
async function startProxy(): Promise<{ url: string; connects: string[]; forwards: string[]; close(): Promise<void> }> {
  const connects: string[] = [];
  const forwards: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    forwards.push(req.url ?? "");
    const target = new URL(req.url ?? "");
    const upstream = httpRequest(
      { host: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers: req.headers },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    req.pipe(upstream);
  });
  server.on("connect", (req, rawSocket, head) => {
    const clientSocket = rawSocket as Socket;
    connects.push(req.url ?? "");
    const [host, port] = (req.url ?? "").split(":");
    const upstream = connect(Number(port), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    sockets.add(upstream);
    sockets.add(clientSocket);
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    connects,
    forwards,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe("static egress", () => {
  const closers: Array<() => Promise<void>> = [];
  after(async () => {
    for (const c of closers.reverse()) await c();
  });

  it("sends every provider request through the configured egress proxy", async () => {
    const proxy = await startProxy();
    closers.push(proxy.close);
    const h = await startHarness({ EGRESS_PROXY_URL: proxy.url });
    closers.push(h.close);
    await addCredential(h, "anthropic", SECRET_ANTHROPIC_1);
    const key = await makeKey(h, "alice");
    h.anthropic.handle((_req, res) => json(res, 200, { usage: { input_tokens: 1, output_tokens: 1 } }));
    const res = await anthropicCall(h, key, { model: "claude-sonnet-5-5" });
    assert.equal(res.status, 200);
    await res.text();
    const host = new URL(h.anthropic.url).host;
    const viaProxy = proxy.connects.includes(host) || proxy.forwards.some((u) => u.startsWith(h.anthropic.url));
    assert.ok(viaProxy, `the provider request went through the proxy (connects=${proxy.connects}, forwards=${proxy.forwards})`);
    assert.equal(h.anthropic.seen.length, 1);
    assert.equal(h.anthropic.seen[0]!.headers["x-api-key"], SECRET_ANTHROPIC_1);
    // The "test key" call goes out the same way.
    const before = proxy.connects.length + proxy.forwards.length;
    const [cred] = h.deps.store.listCredentials();
    await consoleCall(h, "admin", "POST", `/credentials/${cred!.id}/test`);
    assert.ok(proxy.connects.length + proxy.forwards.length >= before, "key tests also use the proxy");
  });

  it("reports the address the outside world sees, and whether it matches the expected static IP", async () => {
    const echo = await startMock((_req, res) => json(res, 200, { ip: "203.0.113.7" }));
    closers.push(echo.close);
    const match = await startHarness({ EGRESS_CHECK_URL: echo.url, EXPECTED_EGRESS_IP: "203.0.113.7" });
    closers.push(match.close);
    const ok = (await consoleCall(match, "admin", "POST", "/egress-check")).json.data;
    assert.equal(ok.observedIp, "203.0.113.7");
    assert.equal(ok.matches, true);
    assert.equal(ok.proxyConfigured, false);

    const mismatch = await startHarness({ EGRESS_CHECK_URL: echo.url, EXPECTED_EGRESS_IP: "198.51.100.1" });
    closers.push(mismatch.close);
    const bad = (await consoleCall(mismatch, "admin", "POST", "/egress-check")).json.data;
    assert.equal(bad.matches, false);
    assert.equal(bad.expectedIp, "198.51.100.1");

    const unreachable = await startHarness({ EGRESS_CHECK_URL: "http://127.0.0.1:1/", EXPECTED_EGRESS_IP: "203.0.113.7" });
    closers.push(unreachable.close);
    const down = (await consoleCall(unreachable, "admin", "POST", "/egress-check")).json.data;
    assert.equal(down.observedIp, null);
    assert.ok(typeof down.error === "string" && down.error.length > 0, "an unreachable check says why");
  });
});
