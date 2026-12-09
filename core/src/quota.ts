import { rmSync } from "fs";
import { readJson, writeJson } from "./store.ts";
import type { Limit } from "./config.ts";

export type { Limit } from "./config.ts";
export type Use = "replies" | "conversation";
export type Taken = { windows: { key: string; start: number }[]; last: boolean };
export type Quota = { resetAt: Date; hours: number };
type Window = { start: number; count: number };
type Entry = [key: string, limit: Limit | undefined];

export function createQuota(file: string) {
  const usage = readJson<Record<string, Window>>(file, {});
  const save = () => writeJson(file, usage);

  function take(limits: Entry[]): Taken | Quota {
    const now = Date.now();
    const active = limits.flatMap(([key, limit]) => {
      if (!limit || limit === "unlimited") return [];
      const { max, hours } = limit;
      const end = (usage[key]?.start ?? 0) + hours * 3_600_000;
      if (now >= end) usage[key] = { start: now, count: 0 };
      const entry = usage[key]!;
      return [{ key, max, hours, entry, resetAt: new Date(entry.start + hours * 3_600_000) }];
    });
    const full = active.find(({ entry, max }) => entry.count >= max);
    if (full) return { resetAt: full.resetAt, hours: full.hours };
    if (!active.length) return { windows: [], last: false };
    active.forEach(({ entry }) => entry.count++);
    save();
    return {
      windows: active.map(({ key, entry }) => ({ key, start: entry.start })),
      last: active.some(({ entry, max }) => entry.count >= max),
    };
  }

  function refund({ windows }: Taken) {
    let changed = false;
    for (const { key, start } of windows.splice(0)) {
      const entry = usage[key];
      if (entry?.start !== start || !entry.count) continue;
      entry.count--;
      changed = true;
    }
    if (changed) save();
  }

  function limitNotice({ resetAt, hours }: Quota, locale: string, timeZone: string) {
    const options = { hour: "numeric", minute: "2-digit", hour12: true, timeZone } as const;
    const format = new Intl.DateTimeFormat(locale, options);
    const hour = format.formatToParts(resetAt).find((part) => part.type === "hour")?.value;
    const at = `${hour === "1" ? "a la" : "a las"} ${format.format(resetAt)}`;
    return `Límite de ${hours} ${hours === 1 ? "hora" : "horas"} alcanzado ∙ se reinicia ${at}`;
  }

  function reset() {
    for (const key of Object.keys(usage)) delete usage[key];
    rmSync(file, { force: true });
  }

  return { take, refund, limitNotice, reset };
}
