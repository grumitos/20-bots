import type Anthropic from "@anthropic-ai/sdk";
import { botError } from "@bots/core/errors";
import { saveSpend, spend, type Spend } from "./store.ts";
import { aiSettings, aiTimeZone } from "./settings.ts";

// Dólares por millón de tokens de Sonnet 5.5, sin recargo por contexto largo
const PRICE = { input: 2, output: 10, read: 0.1, write5m: 2.5, write1h: 4, search: 0.01 };
let reserved = 0;
let reservedSearches = 0;

export const promptTokens = (u: Partial<Anthropic.Usage> = {}) =>
  (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);

const searchesOf = (u?: Anthropic.Usage) => u?.server_tool_use?.web_search_requests ?? 0;

// Sin desglose de la caché escrita, todo cuenta como de 1 hora, que es la que se pide
function cost(u: Anthropic.Usage) {
  const hour = u.cache_creation?.ephemeral_1h_input_tokens ?? u.cache_creation_input_tokens ?? 0;
  const five = (u.cache_creation?.ephemeral_5m_input_tokens ?? 0) * PRICE.write5m;
  const input = u.input_tokens * PRICE.input + (u.cache_read_input_tokens ?? 0) * PRICE.read;
  const tokens = input + five + hour * PRICE.write1h + u.output_tokens * PRICE.output;
  return tokens / 1e6 + searchesOf(u) * PRICE.search;
}

export function today(): Spend {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: aiTimeZone() }).format(new Date());
  const saved = spend();
  return saved?.day === day ? saved : { day, usd: 0, searches: 0 };
}

const searchCap = () => aiSettings()?.maxSearchesPerDay ?? Infinity;

// La estimación es conservadora, pero el uso real puede desviarse:
// sirve para no arrancar llamadas que no caben, no como tope de factura absoluto.
type Reservation = { usd: number; search: boolean; settled?: boolean };

// Decide y reserva en el mismo paso síncrono: dos peticiones no consumen a la vez el mismo saldo
export function reserve(prompt: number, out: number, search = false): Reservation | null {
  const settings = aiSettings();
  if (!settings) return null;
  const state = today();
  const base = ((prompt + 5000) * PRICE.write1h + out * PRICE.output) / 1e6;
  let withSearch = search && settings.webSearch && state.searches + reservedSearches < searchCap();
  if (withSearch && state.usd + reserved + base + PRICE.search > settings.dailyBudgetUsd) withSearch = false;
  const usd = base + (withSearch ? PRICE.search : 0);
  if (state.usd + reserved + usd > settings.dailyBudgetUsd) return null;
  reserved += usd;
  if (withSearch) reservedSearches++;
  return { usd, search: withSearch };
}

export function settle(reservation: Reservation, usage?: Anthropic.Usage) {
  if (reservation.settled) return 0;
  reservation.settled = true;
  reserved = Math.max(0, reserved - reservation.usd);
  if (reservation.search) reservedSearches = Math.max(0, reservedSearches - 1);
  if (!usage) return 0;
  const { day, usd, searches } = today();
  const actual = cost(usage);
  saveSpend({ day, usd: usd + actual, searches: searches + searchesOf(usage) });
  return actual;
}

// La admisión del coste nuevo la decide reserve(); aquí solo se mira lo ya gastado y reservado
export const overBudget = () => !aiSettings() || today().usd + reserved >= (aiSettings()?.dailyBudgetUsd ?? 0);

export const searchesExhausted = () =>
  Boolean(aiSettings()) && today().searches >= searchCap();

export function apiError(err: unknown) {
  const status = (err as { status?: number } | null)?.status;
  const timeout = err instanceof Error && /timeout|abort/i.test(err.name);
  const code = timeout ? "ai_timeout" : `ai_${status ?? "error"}`;
  return botError(code, "Falló la API de Anthropic", err);
}

export function formatStatus(state: string, version: string) {
  const ai = aiSettings();
  const lines = [`Conexión: ${state}`, `En marcha: ${(process.uptime() / 3600).toFixed(1)} h`];
  if (ai) {
    const spent = today();
    lines.push(`Gasto de hoy: ${spent.usd.toFixed(3)} de ${ai.dailyBudgetUsd} USD`);
    lines.push(`Búsquedas: ${spent.searches} de ${ai.maxSearchesPerDay ?? "sin límite"}`);
  } else lines.push("IA: apagada");
  lines.push(`Versión: ${version}`);
  return lines.join("\n");
}
