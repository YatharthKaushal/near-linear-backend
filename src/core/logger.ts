import pino from "pino";
import { env, isProduction } from "../config/env";

export const logger = pino({
  redact: ["req.headers.authorization", "req.headers.cookie", "res.headers['set-cookie']"],
  level: env.NODE_ENV === "test" ? "silent" : "info",
  transport: isProduction
    ? undefined
    : {
        target: "pino-pretty",
        options: { colorize: true, translateTime: "HH:MM:ss", ignore: "pid,hostname" },
      },
});
