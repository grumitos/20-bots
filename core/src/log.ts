import { errorDetail } from "./errors.ts";

type Level = "info" | "ok" | "warn" | "error";
export type Sink = (level: Level, line: string) => void;

// Cada app sustituye el sink para dar color, prefijo, archivo y redacción
let sink: Sink = (level, line) => (level === "error" ? console.error : console.log)(line);

export const setSink = (next: Sink) => (sink = next);

const emit = (level: Level) => (text: string, err?: unknown) =>
  sink(level, err === undefined ? text : `${text}: ${errorDetail(err)}`);
const warned = new Set<string>();
const once = (key: string, text: string) => {
  if (!warned.has(key)) sink("warn", text);
  warned.add(key);
  return null;
};

export const log = { info: emit("info"), ok: emit("ok"), warn: emit("warn"), error: emit("error"), once };
