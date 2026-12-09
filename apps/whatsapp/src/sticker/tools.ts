import { readFile, writeFile } from "fs/promises";
import { join } from "path";
import { ffmpeg, withTemp } from "@bots/core/exec";
import type { Media } from "@bots/core/media";
import { SIZE } from "@bots/core/media";
import { probe, toWebp, withStickerEncodingSlot, type Focus, type Ratio } from "@bots/core/webp";

export const MAX_SECONDS = 9.5;
export const MAX_AUDIO_SECONDS = 10;
const PROFILE = {
  size: SIZE,
  seconds: MAX_SECONDS,
  fps: 15,
  fixedCanvas: true,
  minFrameMs: 8,
  bytes: { animated: 500 * 1024, still: 100 * 1024 },
};
// Margen chico para el redondeo normal del codificador, no para alargar la pista.
const OPUS_DELAY_SECONDS = 0.02;
export type AudioTrack = { data: Buffer; mimetype: "audio/ogg; codecs=opus"; seconds: number };

const isOgg = (data: Buffer) => data.length >= 4 && data.toString("ascii", 0, 4) === "OggS";
const fits = (seconds: number, cap: number) =>
  seconds > 0 && seconds <= cap + OPUS_DELAY_SECONDS;

const trackOf = (data: Buffer, seconds: number): AudioTrack => ({
  data,
  mimetype: "audio/ogg; codecs=opus",
  seconds: Math.max(1, Math.round(seconds)),
});

export const toSticker = (media: Media, ratio?: Ratio, focus?: Focus) => toWebp(media, PROFILE, ratio, focus);

export function toStickerAudio(
  media: Media,
  maxSeconds = MAX_AUDIO_SECONDS,
): Promise<AudioTrack | null> {
  return withStickerEncodingSlot(() => encodeStickerAudio(media, maxSeconds));
}

function encodeStickerAudio(media: Media, maxSeconds: number) {
  return withTemp(async (dir) => {
    const input = join(dir, "input");
    const output = join(dir, "audio.ogg");
    await writeFile(input, media.data);
    const info = await probe(input, media.mimetype, null);
    if (!info.hasAudio) return null;
    const cap = Math.min(maxSeconds, MAX_AUDIO_SECONDS);
    const opus = info.audioCodec === "opus";
    // Un Ogg/Opus real se entrega tal cual: cabecera, códec y sin pista visual.
    if (
      opus &&
      isOgg(media.data) &&
      info.width === 0 &&
      info.height === 0 &&
      fits(info.duration, cap)
    ) {
      return trackOf(media.data, info.duration);
    }
    if (opus) {
      // Otras fuentes Opus se remultiplexan sin recompresión; si el corte no cabe o no
      // produce un Ogg válido, se usa la recodificación de abajo.
      const copy = ["-i", input, "-map", "0:a:0", "-vn"];
      if (info.duration > cap + OPUS_DELAY_SECONDS) copy.push("-t", String(cap));
      copy.push("-c:a", "copy", "-f", "ogg", output);
      try {
        await ffmpeg(copy);
        const data = await readFile(output);
        const copied = await probe(output, "audio/ogg; codecs=opus", null);
        if (copied.audioCodec === "opus" && isOgg(data) && fits(copied.duration, cap)) {
          return trackOf(data, copied.duration);
        }
      } catch {}
    }
    await ffmpeg([
      "-i",
      input,
      "-map",
      "0:a:0",
      "-vn",
      "-t",
      String(cap),
      "-c:a",
      "libopus",
      "-b:a",
      "96k",
      "-ar",
      "48000",
      "-application",
      "audio",
      "-compression_level",
      "10",
      "-f",
      "ogg",
      output,
    ]);
    const outInfo = await probe(output, "audio/ogg; codecs=opus", null);
    const secs = outInfo.duration || Math.min(info.duration || cap, cap);
    return trackOf(await readFile(output), secs);
  });
}
