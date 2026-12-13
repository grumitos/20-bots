import { statSync } from "fs";
import { join } from "path";
import { log, setDataDir } from "./log.ts";
import {
  assertNoSecretKeys,
  dataDir,
  entriesOf,
  isObj,
  limits,
  locale,
  members,
  people,
  sections,
  timeZone,
  type Limits,
  type Obj,
} from "@bots/core/config";
import { readJson } from "@bots/core/store";
import { mediaReplies } from "@bots/core/media-replies";
import { parseAi, configureAi, type AiSettings } from "@bots/core/ai/settings";

export { SECTIONS, type Person } from "@bots/core/config";

export const ROOT = join(import.meta.dir, "..");
const FILE = join(ROOT, "config.json");
let owners = new Set<string>();

// Un móvil de Brasil es el mismo con o sin el 9 añadido en 2012
export const normalizePhone = (value: unknown) =>
  String(value ?? "")
    .replace(/\D/g, "")
    .replace(/^55(\d{2})9?([6-9]\d{7})$/, "55$1$2");

const personId = (key: string) => (key.includes("@") ? key : normalizePhone(key));

function group([id, value]: [string, unknown]) {
  const entry = isObj(value) ? value : { name: value };
  const path = `allowedGroups.${id}`;
  const rules = {
    people: people(entry.people, path, personId, owners),
    limits: limits(entry.limits, path),
  };
  return [id, { name: String(entry.name ?? ""), listed: members(entry, path), ...rules }] as const;
}

// Un valor mal escrito en lo que protege dinero apaga la IA en vez de dejarla sin tope
function ai(source: unknown): AiSettings | null {
  const parsed = parseAi(source);
  if (parsed && isObj(source) && source.country !== undefined && typeof source.country !== "string")
    log.warn("config.json: ai se ignora: country.");
  return parsed;
}

function parse(raw: Obj) {
  assertNoSecretKeys(raw);
  const phones = (list: unknown) =>
    new Set((Array.isArray(list) ? list : []).map(normalizePhone).filter(Boolean));
  owners = phones(raw.ownerPhones);
  return {
    owners,
    phones: phones(raw.allowedPhones),
    people: people(raw.people, "people", personId, owners),
    limits: { chatConversation: { max: 5, hours: 1 }, ...limits(raw.limits, "limits") } as Limits,
    groups: new Map(entriesOf(raw.allowedGroups).map(group)),
    ...sections(raw),
    mediaReplies: mediaReplies(raw.mediaReplies),
    ai: ai(raw.ai),
    timeZone: timeZone(raw.timeZone),
    locale: locale(raw.locale),
  };
}

const first = readJson<Obj | null>(FILE, null);
export const DATA_DIR = dataDir(ROOT, first?.dataDir);
setDataDir(DATA_DIR);
export let config = parse(first ?? {});
if (!first) log.warn("Sin config.json válido: sin grupos ni owners (ver config.example.json).");

configureAi({
  dataDir: DATA_DIR,
  locale: () => config.locale,
  timeZone: () => config.timeZone,
  settings: () => config.ai,
});

export function watchConfig(onChange: () => void) {
  const stamp = () => statSync(FILE, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  let seen = stamp();
  setInterval(() => {
    if (stamp() === seen) return;
    seen = stamp();
    const raw = readJson<Obj | null>(FILE, null);
    if (!isObj(raw)) return log.error("config.json tiene un error de escritura; se mantiene la anterior.");
    try {
      config = parse(raw);
    } catch (err) {
      return log.error("config.json no es válido; se mantiene la anterior", err);
    }
    log.info("Configuración recargada.");
    onChange();
  }, 1000);
}
