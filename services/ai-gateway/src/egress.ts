import { Agent, ProxyAgent, request, type Dispatcher } from "undici";
import type { Config } from "./config.ts";

/**
 * All provider traffic goes through one dispatcher. With EGRESS_PROXY_URL set, every connection
 * is tunnelled through that forward proxy, so providers only ever see the proxy's address. That
 * address is the company's static egress IP (see docs/RUNBOOK.md).
 */
export function createDispatcher(cfg: Config): Dispatcher {
  const options = { headersTimeout: cfg.headersTimeoutMs, bodyTimeout: 0, connect: { timeout: 15_000 } };
  return cfg.egressProxyUrl ? new ProxyAgent({ uri: cfg.egressProxyUrl, ...options }) : new Agent(options);
}

export interface EgressReport {
  proxyConfigured: boolean;
  observedIp: string | null;
  expectedIp: string | null;
  /** null when no expected address is configured. */
  matches: boolean | null;
  error?: string;
}

/** Ask an IP-echo service which address the outside world sees for this gateway. */
export async function checkEgress(cfg: Config, dispatcher: Dispatcher): Promise<EgressReport> {
  const report: EgressReport = {
    proxyConfigured: cfg.egressProxyUrl !== undefined,
    observedIp: null,
    expectedIp: cfg.expectedEgressIp ?? null,
    matches: null,
  };
  try {
    const res = await request(cfg.egressCheckUrl, { dispatcher, headersTimeout: 10_000, bodyTimeout: 10_000 });
    const text = (await res.body.text()).trim();
    let ip = text;
    try {
      const parsed = JSON.parse(text) as { ip?: unknown };
      if (typeof parsed.ip === "string") ip = parsed.ip;
    } catch {
      /* plain-text answer */
    }
    report.observedIp = ip.slice(0, 64);
    if (report.expectedIp !== null) report.matches = report.observedIp === report.expectedIp;
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
  }
  return report;
}
