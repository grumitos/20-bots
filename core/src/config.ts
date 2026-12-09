import { resolve } from "path";
import { log } from "./log.ts";

export const LIMITS = ["replies", "conversation", "chatReplies", "chatConversation"] as const;
export const SECTIONS = ["textReplies", "quickReplies", "stickers", "audios"] as const;

export type Limit = { max: number; hours: number } | "unlimited";
export type Limits = Partial<Record<(typeof LIMITS)[number], Limit>>;
export type Person = Limits & { access?: "allow" | "block" };
export type Obj = Record<string, unknown>;
export type Texts = Record<(typeof SECTIONS)[number], Record<string, string>>;

export const isObj = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const entriesOf = (value: unknown) => Object.entries(isObj(value) ? value : {});

export function check<T>(value: unknown, valid: boolean, path: string, why: string) {
  if (value !== undefined && !valid) log.warn(`config.json: ${path} se ignora: ${why}.`);
  return valid ? (value as T) : undefined;
}

export function limits(source: unknown, path: string): Limits {
  const entries = LIMITS.map((key) => {
    const value = isObj(source) ? source[key] : undefined;
    const { max, hours } = (isObj(value) ? value : {}) as { max?: number; hours?: number };
    const duration = Number(hours);
    const ok =
      value === "unlimited" ||
      (Number.isInteger(max) && max! >= 0 && Number.isFinite(duration) && duration > 0);
    check(value, ok, `${path}.${key}`, 'usa { "max", "hours" } o "unlimited"');
    return [key, ok ? (value === "unlimited" ? value : { max: max!, hours: duration }) : undefined];
  });
  return Object.fromEntries(entries.filter((entry) => entry[1] !== undefined));
}

export function people(
  source: unknown,
  path: string,
  normalize: (id: string) => string,
  owners: Set<string> = new Set(),
) {
  const entries = entriesOf(source).flatMap(([key, entry]) => {
    const id = normalize(key);
    if (!id) return [];
    const rule = isObj(entry) ? entry : { access: entry };
    const ok = rule.access === "allow" || (rule.access === "block" && !owners.has(id));
    const why = "usa allow o block (un owner no se puede bloquear)";
    const access = check<Person["access"]>(rule.access, ok, `${path}.${key}`, why);
    return [[id, { ...limits(rule, `${path}.${key}`), ...(access && { access }) }]];
  });
  return Object.fromEntries(entries) as Record<string, Person>;
}

export function members(entry: unknown, path: string) {
  const value = isObj(entry) ? entry.members : undefined;
  const valid = value === "listed" || value === "everyone";
  const invalid = value !== undefined && !valid;
  // Sin members es el formato legado abierto; uno explícito inválido no debe abrir el grupo.
  if (invalid) {
    log.warn(`config.json: ${path}.members no es válido: usa "everyone" o "listed"; se aplica "listed".`);
  }
  return value === "listed" || invalid;
}

export function texts(section: string, source: unknown) {
  const valid = ([word, text]: [string, unknown]) =>
    check(text, typeof text === "string" && text.trim() !== "", `${section}.${word}`, "sin texto");
  return [section, Object.fromEntries(entriesOf(source).filter(valid))];
}

export function sections(source: Obj) {
  return Object.fromEntries(SECTIONS.map((section) => texts(section, source[section]))) as Texts;
}

export const timeZone = (value: unknown) =>
  check<string>(
    value,
    Intl.supportedValuesOf("timeZone").includes(String(value)),
    "timeZone",
    "no es válida",
  ) ?? "UTC";

export const locale = (value: unknown) =>
  check<string>(
    value,
    /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(String(value)),
    "locale",
    "no es válido",
  ) ?? "es";

export const dataDir = (root: string, value: unknown) =>
  resolve(root, typeof value === "string" ? value : "data");

const SECRET_KEYS = new Set(["ANTHROPIC_API_KEY", "YTDLP_COOKIES_FILE", "DISCORD_TOKEN", "anthropicApiKey", "discordToken"]);

export function assertNoSecretKeys(source: unknown, path = "") {
  if (Array.isArray(source)) {
    source.forEach((item, index) => assertNoSecretKeys(item, `${path}[${index}]`));
    return;
  }
  if (!isObj(source)) return;
  for (const [key, value] of Object.entries(source)) {
    const full = path ? `${path}.${key}` : key;
    if (SECRET_KEYS.has(key)) throw new Error(`config.json: ${full} pertenece a .env, no a config.json.`);
    assertNoSecretKeys(value, full);
  }
}
