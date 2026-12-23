import { loadConfig } from "./config.ts";
import { checkEgress } from "./egress.ts";
import { createGateway } from "./server.ts";

let cfg;
try {
  cfg = loadConfig();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const gateway = createGateway(cfg);
const { log } = gateway.deps;

const port = await gateway.listen();
log.info("ai gateway listening", {
  port,
  host: cfg.host,
  egressProxy: cfg.egressProxyUrl ? "configured" : "none (direct)",
  pms: cfg.pmsOrigin ? "configured" : "not configured",
  bootstrapToken: cfg.adminBootstrapToken ? "enabled" : "disabled",
});
if (cfg.adminBootstrapToken) {
  log.warn("ADMIN_BOOTSTRAP_TOKEN is set. Remove it once an admin can sign in through PMS.");
}
if (!cfg.pmsOrigin && !cfg.adminBootstrapToken) {
  log.warn("Neither PMS_ORIGIN nor ADMIN_BOOTSTRAP_TOKEN is set: nobody can sign in to the console.");
}

// Report which address the outside world sees, so a broken egress proxy is noticed at boot.
if (cfg.expectedEgressIp) {
  void checkEgress(cfg, gateway.deps.dispatcher).then((report) => {
    if (report.error) log.warn("egress check failed", { error: report.error });
    else if (report.matches === false) log.error("egress address does not match EXPECTED_EGRESS_IP", { observed: report.observedIp, expected: report.expectedIp });
    else log.info("egress address confirmed", { observed: report.observedIp });
  });
}

let stopping = false;
const stop = (signal: string): void => {
  if (stopping) return;
  stopping = true;
  log.info("shutting down", { signal });
  void gateway.close().then(() => process.exit(0));
};
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
