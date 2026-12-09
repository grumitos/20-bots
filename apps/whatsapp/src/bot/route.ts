import type { Message } from "whatsapp-web.js";
import { wasSaid } from "../ai/store.ts";
import { findLink } from "@bots/core/links";
import { withoutRange } from "@bots/core/clip";
import { parseFocus, parseRatio, type Focus, type Ratio } from "@bots/core/webp";
import { chatOf, selfIds, widOf, type Raw } from "../wa/identity.ts";
import { hasAudio, hasMedia, messageText } from "../wa/media.ts";
import { findCommand, normalize, type Command } from "./commands.ts";

export type Route = { command: Command; text: string; ratio?: Ratio; focus?: Focus; audio?: boolean };
const STICKER: Command = { kind: "sticker" };
const AI: Command = { kind: "conversation" };
const RATIO = /(?:^|\s)\[?([1-9]\d?):([1-9]\d?)\]?(?=\s|$)/;
const FOCUS = /(?:^|\s)(?:\[?(\d{1,3})%\]?|(arriba|centro|abajo))(?!\p{L}|\p{N})/iu;
const AUDIO_FLAG = /(?:^|\s)(?:audio|sonido|sound)(?=\s|$)/i;

const NOISE =
  /^(?:(?:j[aeiou]){2,}j?|(?:ha){2,}h?|(?:he){2,}|k{2,}|x+d+|lo+l+|ok+|oki|vale|ya|jsjs\w*)$/;

export function isNoise(text: string) {
  const lower = text.normalize("NFKC").toLowerCase();
  const letters = lower.replace(/[\p{P}\p{S}\p{Cf}\p{Mn}\s]/gu, "");
  return !letters || NOISE.test(letters);
}

export const hasSource = (raw: Raw, album: boolean) =>
  album ||
  hasMedia(raw) ||
  hasMedia(raw.quotedMsg) ||
  raw.quotedMsg?.type === "album" ||
  Boolean(findLink(messageText(raw)) ?? findLink(messageText(raw.quotedMsg)));

function ownText(body: string, users: string[]) {
  const words = body.replace(/![\p{L}\p{N}]+/gu, (w) =>
    findCommand(w)?.kind === "conversation" ? "" : w,
  );
  const plain = users.reduce((text, user) => text.replaceAll(`@${user}`, ""), words);
  return plain.replace(/\s+/g, " ").trim();
}

function parseModifiers(body: string, users: string[]) {
  let cleaned = body.replace(/https?:\/\/[^\s<>"]+/gi, " ");
  for (const user of users) cleaned = cleaned.replaceAll(`@${user}`, " ");
  cleaned = cleaned.replace(/![\p{L}\p{N}]+/gu, (w) => (findCommand(w) ? " " : w));
  cleaned = normalize(withoutRange(cleaned));
  const ratioMatch = cleaned.match(RATIO);
  const ratio = parseRatio(ratioMatch?.slice(1, 3).join(":"));
  const ratioEnd = ratioMatch ? (ratioMatch.index ?? 0) + ratioMatch[0].length : 0;
  const anchor = ratioMatch && cleaned.slice(ratioEnd).match(/^\s+\[?(\d{1,3})\]?(?=\s|$)/);
  if (ratioMatch) {
    cleaned = cleaned.slice(0, ratioMatch.index) + " " + cleaned.slice(ratioEnd + (anchor?.[0].length ?? 0));
  }
  const audioMatch = cleaned.match(AUDIO_FLAG);
  if (audioMatch) cleaned = cleaned.replace(audioMatch[0], " ");
  const focusMatch = ratio ? cleaned.match(FOCUS) : null;
  const bare = ratio && !focusMatch ? cleaned.trim().match(/^\[?(\d{1,3})\]?$/u) : null;
  const focus = parseFocus(focusMatch?.[2] ?? focusMatch?.[1] ?? anchor?.[1] ?? bare?.[1]);
  if (focusMatch) cleaned = cleaned.replace(focusMatch[0], " ");
  else if (bare) cleaned = "";
  return { ratio, focus, audio: Boolean(audioMatch), clean: cleaned.replace(/\s+/g, " ").trim() };
}

export async function route(msg: Message, raw: Raw, album: boolean): Promise<Route | null> {
  const chatId = chatOf(raw);
  const body = msg.body || messageText(raw);
  const written = findCommand(body);
  const self = await selfIds();
  const users = self.map((id) => id.split("@")[0]!);
  const text = ownText(body, users);
  if (written) {
    const { kind } = written;
    if (
      kind === "sticker" || kind === "audioSticker" || kind === "celebrate" ||
      kind === "textReplies" || kind === "stickers" || kind === "video" || kind === "clip"
    ) {
      const { ratio, focus, audio } = parseModifiers(body, users);
      return { command: written, text, ratio, focus, audio: kind === "audioSticker" || (kind === "sticker" && audio) };
    }
    return { command: written, text };
  }
  const quotesAi = Boolean(raw.quotedStanzaID && wasSaid(chatId, raw.quotedStanzaID));
  const trivial = isNoise(text) && raw.type !== "image";
  const tagged = users.some((user) => body.includes(`@${user}`));
  const mentioned = tagged || msg.mentionedIds.some((id) => self.includes(widOf(id)));
  if (quotesAi && (!trivial || mentioned)) return { command: AI, text };
  if (!mentioned) return null;
  const mods = parseModifiers(body, users);
  const audioInput = mods.audio && (hasAudio(raw) || hasAudio(raw.quotedMsg));
  if (hasSource(raw, album) || audioInput || (raw.quotedMsg?.type === "chat" && isNoise(mods.clean))) {
    return { command: STICKER, text, ratio: mods.ratio, focus: mods.focus, audio: mods.audio };
  }
  return { command: AI, text: isNoise(text) ? "" : text };
}
