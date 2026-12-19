import { existsSync } from "fs";
import {
  ApplicationCommandType,
  AttachmentBuilder,
  ContextMenuCommandBuilder,
  MessageFlags,
  SlashCommandBuilder,
  type Attachment,
  type ChatInputCommandInteraction,
  type MessageContextMenuCommandInteraction,
} from "discord.js";
import type { Browser } from "puppeteer-core";
import { imageDataUri, renderText, type TextCard } from "@bots/core/bubble";
import { findLink, linkMedia } from "@bots/core/links";
import { log } from "@bots/core/log";
import type { Media } from "@bots/core/media";
import { toWebp, type Focus, type Profile, type Ratio } from "@bots/core/webp";
import {
  addSourceOptions,
  attachmentLimit,
  FRAMING_ERROR,
  framingOptions,
  fromAttachment,
  fromLink,
  getLinkItems,
  readFraming,
  readMediaSource,
  SOURCE_ERROR,
  STICKER_LINK_ERROR,
} from "../media.ts";
import type { Command } from "./types.ts";

// Adjunto WebP de 512 px: 512 KB estático y 1 MB animado, 10 s a 15 fps
const PROFILE: Profile = { size: 512, seconds: 10, fps: 15, bytes: { animated: 1024 * 1024, still: 512 * 1024 } };
const CARD = { size: 512, margin: 8, maxContent: 440, maxChars: 600 };
const VISUAL_NAME = /\.(?:png|jpe?g|gif|webp|avif|mp4|webm|mov|m4v)$/i;
const AVATAR_OPTS = { extension: "png", size: 128 } as const;
export const STICKER_ERROR = "No se pudo crear el sticker.";

type Source = { file: Attachment | null; url: string | null; text: string | null; ratio?: Ratio; focus?: Focus; problem: string };
type ReplyInteraction = ChatInputCommandInteraction | MessageContextMenuCommandInteraction;
type Loader = () => Promise<Media>;
type CardAuthor = { name: string; avatarUrl: string; at: Date };

const windows = process.platform === "win32";
const webpFile = (data: Buffer) => [new AttachmentBuilder(data, { name: "sticker.webp" })];

export const sourceOptions = (builder: SlashCommandBuilder) =>
  framingOptions(addSourceOptions(builder, "Imagen, GIF o video adjunto.", "Enlace de TikTok, Douyin, X, Instagram o comentario de YouTube."));

export function readSource(interaction: ChatInputCommandInteraction, acceptsText = false): Source {
  const { file, url } = readMediaSource(interaction);
  const text = acceptsText ? interaction.options.getString("texto")?.trim() || null : null;
  const { ratio, focus, invalid } = readFraming(interaction);
  const problem =
    [file, url, text].filter(Boolean).length !== 1
      ? acceptsText ? STICKER_ERROR : SOURCE_ERROR
      : url && !findLink(url)
        ? STICKER_LINK_ERROR
        : invalid
          ? FRAMING_ERROR
          : "";
  return { file, url, text, ratio, focus, problem };
}

export const sourceMedia = ({ file, url }: Source): Promise<Media> =>
  file ? fromAttachment(file) : fromLink(url!);

const profileFor = (cap: number): Profile =>
  cap >= PROFILE.bytes.animated
    ? PROFILE
    : { ...PROFILE, bytes: { animated: Math.min(PROFILE.bytes.animated, cap), still: Math.min(PROFILE.bytes.still, cap) } };

const loadersOf = async ({ file, url }: Source): Promise<Loader[]> => {
  if (file) return [() => fromAttachment(file)];
  // Cada elemento se carga al enviarlo: el carrusel no retiene medios ya usados.
  return (await getLinkItems(url!)).map((item) => () => linkMedia(item));
};

const failure = (interaction: ReplyInteraction) =>
  interaction.editReply({ content: STICKER_ERROR }).catch(() => undefined);

async function runSticker(interaction: ReplyInteraction, task: () => Promise<boolean>) {
  try {
    await interaction.deferReply();
    return await task();
  } catch (err) {
    log.warn("/sticker falló", err);
    await failure(interaction);
    return false;
  }
}

async function deliver(
  interaction: ReplyInteraction, loaders: Loader[], profile: Profile, ratio?: Ratio, focus?: Focus,
) {
  let sent = 0;
  for (const load of loaders) {
    try {
      const sticker = await toWebp(await load(), profile, ratio, focus);
      const files = webpFile(sticker.data);
      if (sent === 0) await interaction.editReply({ files });
      else await interaction.followUp({ files });
      sent++;
    } catch (err) {
      log.warn("/sticker falló", err);
    }
  }
  if (sent) return true;
  await failure(interaction);
  return false;
}

const execute: Command["execute"] = async (interaction) => {
  const source = readSource(interaction, true);
  if (source.problem) {
    await interaction.reply({ content: source.problem, flags: MessageFlags.Ephemeral });
    return false;
  }
  return runSticker(interaction, async () => {
    if (source.text) {
      const media = await textSticker(interaction, source.text);
      await interaction.editReply({ files: webpFile(media.data) });
      return true;
    }
    return deliver(interaction, await loadersOf(source), profileFor(attachmentLimit(interaction)), source.ratio, source.focus);
  });
};

const definition = (name: string) =>
  sourceOptions(
    new SlashCommandBuilder().setName(name).setDescription("Convierte una imagen, GIF o video en un WebP."),
  ).addStringOption((option) => option.setName("texto").setDescription("Texto para la tarjeta."));

export const sticker: Command = { data: definition("sticker"), use: "replies", execute };
export const s: Command = { data: definition("s"), use: "replies", execute };

function systemChrome() {
  return windows
    ? [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      ].find(existsSync)
    : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(existsSync);
}

let browser: Browser | undefined;
let launching: Promise<Browser> | undefined;
let closed = false;

async function chromium() {
  if (closed) throw new Error("El navegador se está cerrando");
  if (browser?.connected) return browser;
  launching ??= (async () => {
    const { default: puppeteer } = await import("puppeteer-core");
    const executablePath = Bun.env.CHROME_PATH?.trim() || systemChrome();
    if (!executablePath) throw new Error("No hay Chrome disponible");
    const launched = await puppeteer.launch({
      executablePath,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--hide-scrollbars"],
    });
    if (closed) {
      await launched.close().catch(() => undefined);
      throw new Error("El navegador se está cerrando");
    }
    launched.once("disconnected", () => {
      if (browser === launched) browser = undefined;
    });
    browser = launched;
    return launched;
  })().finally(() => {
    launching = undefined;
  });
  return launching;
}

export async function closeBrowser() {
  closed = true;
  const targets = new Set<Browser>();
  if (browser) targets.add(browser);
  browser = undefined;
  if (launching) {
    const started = await launching.catch(() => undefined);
    if (started) targets.add(started);
  }
  await Promise.allSettled([...targets].map((instance) => instance.close()));
}

const cardDocument = async (author: CardAuthor, avatar: string | null) => {
  const { config } = await import("../config.ts");
  const time = new Intl.DateTimeFormat(config.locale, {
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: config.timeZone,
  }).format(author.at);
  const picture = avatar
    ? `<img class="avatar" src="${Bun.escapeHTML(avatar)}">`
    : `<div class="avatar initials">${Bun.escapeHTML(Array.from(author.name)[0]?.toLocaleUpperCase() ?? "?")}</div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  html, body { margin: 0; background: transparent; }
  body { width: ${CARD.size}px; height: ${CARD.size}px; display: flex; align-items: center; justify-content: center; overflow: hidden;
    color: #F4EFE6; font-family: "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
    text-rendering: optimizeLegibility; -webkit-font-smoothing: antialiased; }
  #wrap { position: relative; max-width: 440px; transform-origin: center; }
  .card { box-sizing: border-box; max-width: 420px; background: #1E2430; border-left: 4px solid #E0A458; border-radius: 12px;
    padding: 14px 18px 16px 16px; box-shadow: 0 10px 30px rgba(0, 0, 0, .32); }
  .head { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
  .avatar { width: 40px; height: 40px; border-radius: 50%; flex: none; object-fit: cover; }
  .avatar.initials { display: flex; align-items: center; justify-content: center; background: #E0A458;
    color: #1E2430; font-size: 20px; font-weight: 600; }
  .who { min-width: 0; }
  .name { font-size: 16px; line-height: 20px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .time { font-size: 12px; line-height: 16px; color: #A9B4C2; }
  .text-wrap { font-size: 18px; line-height: 26px; white-space: pre-wrap; overflow-wrap: break-word; }
  </style></head><body><div id="wrap"><div class="card"><div class="head">${picture}
  <div class="who"><div class="name">${Bun.escapeHTML(author.name)}</div><div class="time">${Bun.escapeHTML(time)}</div></div>
  </div><div class="text-wrap"><span class="text"></span></div></div></div></body></html>`;
};

async function cardSticker(author: CardAuthor, text: string, limit: number): Promise<Media> {
  const card: TextCard = {
    html: await cardDocument(author, await imageDataUri(author.avatarUrl)),
    format: (value) => Bun.escapeHTML(value),
    maxChars: CARD.maxChars,
    maxContent: CARD.maxContent,
    size: CARD.size,
    margin: CARD.margin,
  };
  const png = await renderText({ newPage: async () => (await chromium()).newPage() }, card, text);
  return toWebp(png, profileFor(limit));
}

export const textSticker = (interaction: ChatInputCommandInteraction, text: string): Promise<Media> =>
  cardSticker(
    { name: interaction.user.displayName || interaction.user.username, avatarUrl: interaction.user.displayAvatarURL(AVATAR_OPTS), at: new Date() },
    text,
    attachmentLimit(interaction),
  );

const isVisual = (attachment: Attachment) => {
  const type = (attachment.contentType ?? "").split(";")[0]!.trim().toLowerCase();
  return (type.startsWith("image/") && type !== "image/svg+xml") || type.startsWith("video/") || VISUAL_NAME.test(attachment.name);
};

const messageExecute: Command<MessageContextMenuCommandInteraction>["execute"] = async (interaction) => {
  const target = interaction.targetMessage;
  const visuals = [...target.attachments.values()].filter(isVisual);
  const text = target.content.trim();
  if (!visuals.length && !text) {
    await interaction.reply({ content: STICKER_ERROR, flags: MessageFlags.Ephemeral });
    return false;
  }
  return runSticker(interaction, async () => {
    if (visuals.length) {
      return deliver(interaction, visuals.map((visual) => () => fromAttachment(visual)), profileFor(attachmentLimit(interaction)));
    }
    const media = await cardSticker(
      {
        name: target.member?.displayName ?? target.author.displayName ?? target.author.username,
        avatarUrl: target.member?.displayAvatarURL(AVATAR_OPTS) ?? target.author.displayAvatarURL(AVATAR_OPTS),
        at: target.createdAt,
      },
      text,
      attachmentLimit(interaction),
    );
    await interaction.editReply({ files: webpFile(media.data) });
    return true;
  });
};

export const stickerMessage: Command<MessageContextMenuCommandInteraction> = {
  data: new ContextMenuCommandBuilder().setName("Sticker").setType(ApplicationCommandType.Message),
  use: "replies",
  execute: messageExecute,
};
