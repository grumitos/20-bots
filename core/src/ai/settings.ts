import { isObj } from "../config.ts";
import { log } from "../log.ts";

export type AiSettings = {
  dailyBudgetUsd: number;
  webSearch: boolean;
  farewell: string;
  country?: string;
  maxSearchesPerDay?: number;
};

type Runtime = {
  dataDir: string;
  locale: () => string;
  timeZone: () => string;
  settings: () => AiSettings | null;
};

const DEFAULTS = { dailyBudgetUsd: 1, webSearch: true, farewell: "Adiós" };

// La IA es opt-in: sin "enabled": true no se devuelve configuración
export function parseAi(source: unknown): AiSettings | null {
  if (!isObj(source) || source.enabled !== true) return null;
  const dailyBudgetUsd =
    source.dailyBudgetUsd === undefined ? DEFAULTS.dailyBudgetUsd : source.dailyBudgetUsd;
  const webSearch = source.webSearch === undefined ? DEFAULTS.webSearch : source.webSearch;
  const farewell = source.farewell === undefined ? DEFAULTS.farewell : source.farewell;
  const country = typeof source.country === "string" ? source.country : undefined;
  const searches = source.maxSearchesPerDay;
  if (
    typeof dailyBudgetUsd !== "number" ||
    !Number.isFinite(dailyBudgetUsd) ||
    dailyBudgetUsd < 0 ||
    typeof webSearch !== "boolean" ||
    typeof farewell !== "string" ||
    (searches !== undefined &&
      (typeof searches !== "number" || !Number.isInteger(searches) || searches < 0))
  ) {
    log.error("La IA queda apagada: la sección ai de config.json tiene un valor mal escrito.");
    return null;
  }
  return {
    dailyBudgetUsd,
    webSearch,
    farewell,
    ...(country !== undefined && { country }),
    ...(searches !== undefined && { maxSearchesPerDay: searches }),
  };
}

let runtime: Runtime | undefined;

export function configureAi(next: Runtime) {
  runtime = next;
}

export const aiSettings = () => runtime?.settings() ?? null;
export const aiLocale = () => runtime?.locale() ?? "es";
export const aiTimeZone = () => runtime?.timeZone() ?? "UTC";

export function aiDataDir() {
  if (!runtime) throw new Error("La IA no está configurada en este proceso");
  return runtime.dataDir;
}
