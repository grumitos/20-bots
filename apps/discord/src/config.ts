import { existsSync } from "fs";
import { basename, isAbsolute, join, relative, resolve } from "path";
import type { ChatInputCommandInteraction, ContextMenuCommandInteraction } from "discord.js";
import { parseAi } from "@bots/core/ai/settings";
import { log } from "@bots/core/log";
import {
  SECTIONS,
  assertNoSecretKeys,
  check,
  dataDir,
  entriesOf,
  isObj,
  limits,
  locale,
  members,
  people,
  sections,
  texts,
  timeZone,
  type Limits,
  type Obj,
  type Person,
} from "@bots/core/config";
import { createQuota, type Taken, type Use } from "@bots/core/quota";
import { readJson } from "@bots/core/store";
import { mediaReplies } from "@bots/core/media-replies";

export type Actor = Pick<
  ChatInputCommandInteraction | ContextMenuCommandInteraction,
  "guildId" | "channelId" | "user"
>;
export type AssetSection = "stickers" | "audios" | "celebrations";
export type Reply = { section: (typeof SECTIONS)[number]; value: string };

export const ROOT = join(import.meta.dir, "..");
const FILE = join(ROOT, "config.json");
const ID = /^\d{17,20}$/;
const WEBP = /\.webp$/i;
const AUDIO = /\.(?:ogg|opus|mp3|m4a|aac|wav)$/i;
const AUDIO_SECTIONS = new Set(["audios"]);
const ASSETS = join(ROOT, "assets");
const DIRS: Record<AssetSection, string> = {
  stickers: "stickers",
  audios: "audios",
  celebrations: "celebration",
};
type Scope = { listed: boolean; people: Record<string, Person>; limits: Limits };
let owners = new Set<string>();

const idOf = (value: unknown, path: string) =>
  check<string>(value, typeof value === "string" && ID.test(value), path, "no es un id");

function ids(source: unknown, path: string) {
  const list = Array.isArray(source) ? source : [];
  return new Set(
    list.flatMap((value, index) => {
      const id = idOf(value, `${path}[${index}]`);
      return id ? [id] : [];
    }),
  );
}

const personId = (key: string) => (ID.test(key) ? key : "");

function scopes(source: unknown, name: string) {
  const scopes = new Map<string, Scope>();
  for (const [rawId, value] of entriesOf(source)) {
    const id = idOf(rawId, name);
    if (!id) continue;
    const entry = isObj(value) ? value : {};
    const path = `${name}.${id}`;
    scopes.set(id, {
      listed: members(entry, path),
      people: people(entry.people, path, personId, owners),
      limits: limits(entry.limits, path),
    });
  }
  return scopes;
}

function parse(raw: Obj) {
  owners = ids(raw.owners, "owners");
  return {
    token,
    guildId,
    dataDir: DATA_DIR,
    timeZone: timeZone(raw.timeZone),
    locale: locale(raw.locale),
    ai: parseAi(raw.ai),
    owners,
    limits: limits(raw.limits, "limits"),
    people: people(raw.people, "people", personId, owners),
    channels: scopes(raw.channels, "channels"),
    guilds: scopes(raw.guilds, "guilds"),
    ...sections(raw),
    mediaReplies: mediaReplies(raw.mediaReplies),
    celebrations: texts("celebrations", raw.celebrations)[1] as Record<string, string>,
  };
}

const token = Bun.env.DISCORD_TOKEN?.trim();
if (!token) throw new Error("Falta DISCORD_TOKEN en .env");
const guildId = Bun.env.DISCORD_GUILD_ID?.trim() || undefined;
const first = readJson<Obj | null>(FILE, null);
if (existsSync(FILE) && !isObj(first)) {
  log.error("config.json de Discord no es un objeto válido; no se inicia.");
  throw new Error("config.json de Discord inválido");
}
const raw = isObj(first) ? first : {};
assertNoSecretKeys(raw);
export const DATA_DIR = dataDir(ROOT, raw.dataDir);
const quotas = createQuota(join(DATA_DIR, "quotas.json"));
export const config = parse(raw);

export const isOwner = (interaction: Actor) => config.owners.has(interaction.user.id);

function scopeOf(interaction: Actor) {
  const guild = interaction.guildId ? config.guilds.get(interaction.guildId) : undefined;
  const channel = config.channels.get(interaction.channelId);
  return { guild, channel };
}

function personOf(
  userId: string,
  channel: Scope | undefined,
  guild: Scope | undefined,
): Person {
  return {
    ...config.people[userId],
    ...guild?.people[userId],
    ...channel?.people[userId],
  };
}

export function mayUse(interaction: Actor) {
  if (isOwner(interaction)) return true;
  const { guild, channel } = scopeOf(interaction);
  const access = personOf(interaction.user.id, channel, guild).access;
  const scope = channel ?? guild;
  return scope?.listed ? access === "allow" : access !== "block";
}

export function take(
  use: Use,
  interaction: Actor,
): Taken | { resetAt: Date; hours: number } {
  if (isOwner(interaction)) return { windows: [], last: false };
  const { guild, channel } = scopeOf(interaction);
  const userId = interaction.user.id;
  const channelId = interaction.channelId;
  const person = personOf(userId, channel, guild);
  const chatUse = use === "replies" ? "chatReplies" : "chatConversation";
  const personLimit = person[use] ?? channel?.limits[use] ?? guild?.limits[use] ?? config.limits[use];
  const chatLimit = channel?.limits[chatUse] ?? guild?.limits[chatUse] ?? config.limits[chatUse];
  return quotas.take([
    [`${use}:${channelId}:${userId}`, personLimit],
    [`${use}:${channelId}`, chatLimit],
  ]);
}

export const refund = quotas.refund;

export const limitNotice = (quota: { resetAt: Date; hours: number }) =>
  quotas.limitNotice(quota, config.locale, config.timeZone);

export function replyOf(name: string): Reply | undefined {
  for (const section of SECTIONS) {
    const entries = config[section];
    if (Object.hasOwn(entries, name)) return { section, value: entries[name]! };
  }
}

export async function readAsset(section: AssetSection, name: string, maxBytes: number) {
  const extension = AUDIO_SECTIONS.has(section) ? AUDIO : WEBP;
  if (!extension.test(name)) throw new Error(`Asset no válido: ${section}/${name}`);
  const root = resolve(ASSETS, DIRS[section]);
  const file = resolve(root, name);
  const relativePath = relative(root, file);
  if (!relativePath || relativePath.startsWith("..") || isAbsolute(relativePath))
    throw new Error(`Ruta de asset no válida: ${section}/${name}`);
  const asset = Bun.file(file);
  if (!asset.size || asset.size > maxBytes) throw new Error(`Asset fuera del límite: ${section}/${name}`);
  return { data: Buffer.from(await asset.arrayBuffer()), name: basename(file) };
}

export async function celebration(maxBytes: number) {
  const files = Object.values(config.celebrations);
  if (!files.length) throw new Error("No hay celebraciones configuradas.");
  return readAsset("celebrations", files[Math.floor(Math.random() * files.length)]!, maxBytes);
}
