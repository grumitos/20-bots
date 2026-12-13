import type { MessageSendOptions as Options } from "whatsapp-web.js";
import { botError, errorDetail } from "@bots/core/errors";
import { createKeyedQueue } from "@bots/core/exec";
import { SIZE } from "@bots/core/media";
import { webpInfo } from "@bots/core/webp";
import type { AudioTrack } from "../sticker/tools.ts";
import { client, page, type Loose } from "./client.ts";
import { chatOf, isGroup, messageId, widOf, type Raw } from "./identity.ts";
import { prepareMessage, toWhatsApp, type StickerAudio } from "./media.ts";
import type { Media } from "@bots/core/media";

export type SendOptions = Options & {
  stickerAudio?: AudioTrack;
  extra?: Record<string, unknown>;
};

const PREPARE_TIMEOUT_MS = 30_000;
const SEND_TIMEOUT_MS = 45_000;
const REACT_TIMEOUT_MS = 15_000;

const sending = new Map<string, Promise<string>>();
let notifySent: ((id: string) => void) | undefined;

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export const onSent = (fn: (id: string) => void) => {
  notifySent = fn;
};

export const enqueue = createKeyedQueue();

export const waitForOwnSend = (chatId: string) => sending.get(chatId)?.catch(() => undefined);

// Habilita en WhatsApp Web el soporte nativo de audioStickerMessage (recepción, envío y reproducción)
export async function enableSoundStickers() {
  await withTimeout(
    page().evaluate(() => {
      try {
        const gating = window.require("WAWebSoundStickerGating");
        if (!gating) return;
        const yes = (() => true) as unknown as Loose;
        if (!gating.isSoundStickerConsumptionEnabled?.()) gating.isSoundStickerConsumptionEnabled = yes;
        if (!gating.isSoundStickerCreationEnabled?.()) gating.isSoundStickerCreationEnabled = yes;
        if (!gating.isSoundStickerPlaybackEnabled?.()) gating.isSoundStickerPlaybackEnabled = yes;
      } catch {}
    }),
    REACT_TIMEOUT_MS,
    () => new Error("wa_sound_sticker_timeout"),
  ).catch(() => undefined);
}

async function uploadStickerAudio(track: AudioTrack): Promise<StickerAudio> {
  return page()
    .evaluate(
      async ({ data, mimetype, seconds }) => {
        let uploadManager: Loose;
        let qpl: Loose;
        try {
          uploadManager = window.require("WAWebUploadManager");
          qpl = window.require("WAWebStartMediaUploadQpl");
          window.require("WAWebStickersGenerateStickerMessageProto");
        } catch {
          throw new Error("audio_sticker_unsupported");
        }
        const file = window.WWebJS.mediaInfoToFile({ data, mimetype });
        const filehash = String(await window.WWebJS.getFileHash(file));
        const raw = new Uint8Array(32);
        window.crypto.getRandomValues(raw);
        let bin = "";
        for (const b of raw) bin += String.fromCharCode(b);
        const mediaKey = btoa(bin);
        const up = await uploadManager.encryptAndUpload({
          blob: file,
          type: "audio",
          signal: new AbortController().signal,
          mediaKey,
          uploadQpl: qpl.startMediaUploadQpl({ entryPoint: "MediaUpload" }),
        });
        return {
          deprecatedMms3Url: up.url ? String(up.url) : null,
          directPath: up.directPath ? String(up.directPath) : null,
          mediaKey: up.mediaKey ? String(up.mediaKey) : mediaKey,
          mediaKeyTimestamp: Number(up.mediaKeyTimestamp) || Math.floor(Date.now() / 1000),
          filehash,
          encFilehash: up.encFilehash ? String(up.encFilehash) : null,
          size: Number(file.size),
          duration: seconds,
          mimetype,
        };
      },
      { data: track.data.toString("base64"), mimetype: track.mimetype, seconds: track.seconds },
    )
    .catch((err) => {
      if (err instanceof Error && err.message.includes("audio_sticker_unsupported")) {
        throw botError("audio_sticker_unsupported", "WhatsApp Web no soporta stickers con audio", err);
      }
      throw err;
    });
}

export async function send(chatId: string, content: string | Media, options: SendOptions = {}) {
  const { stickerAudio, ...rest } = options;
  await withTimeout(
    prepareMessage(typeof content !== "string"),
    PREPARE_TIMEOUT_MS,
    () => botError("wa_send_timeout", "WhatsApp tardó demasiado en preparar el envío."),
  );
  let extra = rest.extra ? { ...rest.extra } : undefined;
  if (rest.sendMediaAsSticker && typeof content !== "string") {
    const meta = webpInfo(content.data);
    const dims = meta
      ? { width: meta.width || SIZE, height: meta.height || SIZE, isAnimated: meta.animated }
      : undefined;
    if (stickerAudio) {
      await enableSoundStickers();
      const uploaded = await withTimeout(
        uploadStickerAudio(stickerAudio),
        PREPARE_TIMEOUT_MS,
        () => botError("wa_send_timeout", "WhatsApp tardó demasiado en subir el audio del sticker."),
      );
      extra = { ...extra, ...dims, stickerAudio: uploaded };
    } else if (dims) {
      extra = { ...extra, ...dims };
    }
  }
  const body = typeof content === "string" ? content : toWhatsApp(content);
  const sent = client
    .sendMessage(chatId, body, {
      ...rest,
      ...(rest.quotedMessageId ? { ignoreQuoteErrors: false } : {}),
      ...(extra ? { extra } : {}),
      waitUntilMsgSent: true,
    } as Options)
    .then((message) => {
      const key = message?.id as Raw["id"] | undefined;
      if (!key?.id) throw botError("wa_send_uncertain", "WhatsApp did not return the sent message.");
      const id = messageId(key);
      try {
        notifySent?.(id);
      } catch (err) {
        console.error("Could not record the sent message", errorDetail(err));
      }
      return id;
    });
  const task = withTimeout(sent, SEND_TIMEOUT_MS, () =>
    botError("wa_send_uncertain", "WhatsApp tardó demasiado en confirmar el envío."),
  );
  sending.set(chatId, task);
  try {
    return await task;
  } finally {
    if (sending.get(chatId) === task) sending.delete(chatId);
  }
}

export async function react(id: string, emoji: string) {
  await withTimeout(
    client.sendReaction(id, emoji),
    REACT_TIMEOUT_MS,
    () => botError("wa_react_timeout", "WhatsApp tardó demasiado en enviar la reacción."),
  );
}

// La cita trae solo el id corto, sin decir si el citado es propio: se busca completo en la página
export async function quotedId(raw: Raw): Promise<string | undefined> {
  const chatId = chatOf(raw);
  const participant = widOf(raw.quotedParticipant);
  const author = isGroup(chatId) && participant ? `_${participant}` : "";
  const ids = [
    `false_${chatId}_${raw.quotedStanzaID}${author}`,
    `true_${chatId}_${raw.quotedStanzaID}${author}`,
    ...(author ? [`true_${chatId}_${raw.quotedStanzaID}`] : []),
  ];
  const lookup = async (stanzaId: string, chatId: string, ids: string[]) => {
    const { Msg } = window.require("WAWebCollections");
    const known = Msg.getModelsArray().find((m: Loose) =>
      String(m.id.id) === stanzaId && String(m.id.remote) === chatId,
    );
    if (known) return String(known.id);
    for (const id of ids)
      if (Msg.get(id) || (await Msg.getMessagesById([id]))?.messages?.[0]) return id;
    return null;
  };
  const found = withTimeout(
    page().evaluate(lookup, String(raw.quotedStanzaID), chatId, ids),
    REACT_TIMEOUT_MS,
    () => new Error("wa_quote_timeout"),
  );
  return (await found.catch(() => null)) ?? undefined;
}
