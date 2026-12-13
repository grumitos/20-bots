import { accessSync, constants } from "fs";
import { readdir, readFile, stat, writeFile, copyFile, chmod } from "fs/promises";
import { join } from "path";
import { botError } from "./errors.ts";
import { LINK_MEDIA_BYTES, probeRemoteMedia, USER_AGENT } from "./links/guard.ts";
import { findLink, linkMedia, scanUrls, type LinkItem, type MediaKind } from "./links/index.ts";
import { youtubeVideoId } from "./links/youtube.ts";
import { classifyYtDlp, runYtDlp } from "./links/ytdlp.ts";
import { log } from "./log.ts";
import { ffmpeg, withTemp } from "./exec.ts";
import { probeMedia, type Media, type MediaStream } from "./media.ts";
import { cropFilter, type Crop } from "./webp.ts";

export const MAX_MEDIA_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_SECONDS = 180;
export const MAX_CLIP_SECONDS = 60;
export const MAX_AUDIO_SECONDS = 600;

export type Range = { start: number; end: number };
export const rangeLength = ({ start, end }: Range) => Math.round((end - start) * 1000) / 1000;

const TIME = String.raw`\d{1,3}(?::\d{1,2}){0,2}(?:\.\d{1,3})?`;
const RANGE = new RegExp(`(?<!\\d)(${TIME})\\s*-\\s*(${TIME})(?!\\d)`);
export const withoutRange = (text: string) => text.replace(RANGE, " ");

const seconds = (value: string) => {
  const parts = value.split(":");
  const secs = Number(parts.pop());
  if (!Number.isFinite(secs) || secs < 0) return null;
  if (!parts.length) return secs;
  if (secs > 60 || parts.some((part) => !/^\d+$/.test(part))) return null;
  if (parts.length === 1) return Number(parts[0]) * 60 + secs;
  const [hours, minutes] = parts.map(Number);
  return minutes! < 60 ? hours! * 3600 + minutes! * 60 + secs : null;
};

export function parseRange(text: string): Range | null {
  const clean = text.replace(/https?:\/\/\S+/gi, " ");
  const match = clean.match(RANGE);
  if (!match) return null;
  const start = seconds(match[1]!);
  const end = seconds(match[2]!);
  return start === null || end === null || end <= start ? null : { start, end };
}

function findYoutube(text: string) {
  for (const url of scanUrls(text)) {
    const id = youtubeVideoId(url);
    if (id) return `https://www.youtube.com/watch?v=${id}`;
  }
  return null;
}

export function findMediaLink(text: string) {
  const youtube = findYoutube(text);
  return youtube ? { youtube } : findLink(text);
}

function cookiesFile() {
  const path = process.env.YTDLP_COOKIES_FILE;
  if (!path) return null;
  try {
    accessSync(path, constants.R_OK);
    return path;
  } catch {
    log.once("cookies", "Las cookies de YouTube no son legibles.");
    return null;
  }
}

function commonArgs(cookies: string | null) {
  const args = [
    "--ignore-config", "--no-playlist", "--quiet", "--no-warnings", "--no-progress",
    "--no-check-formats", "--socket-timeout", "15", "--retries", "2",
    // YouTube bloquea las peticiones autenticadas por IPv6 desde el sandbox.
    "--force-ipv4",
  ];
  if (cookies) {
    const deno = process.env.YTDLP_DENO;
    if (deno) args.push("--js-runtimes", `deno:${deno}`);
    args.push("--extractor-args", "youtube:player_client=web_safari,web_embedded,mweb");
  } else {
    args.push("--no-js-runtimes", "--extractor-args", "youtube:player_client=visionos");
  }
  return args;
}

async function ytdlpRun(args: string[], timeout = 240_000) {
  const cookies = cookiesFile();
  const base = commonArgs(cookies);
  const execute = (extra: string[] = []) => runYtDlp([...extra, ...base, ...args], timeout);
  try {
    if (!cookies) return await execute();
    return await withTemp(async (dir) => {
      const copy = join(dir, "cookies.txt");
      await copyFile(cookies, copy);
      await chmod(copy, 0o600);
      return execute(["--cookies", copy]);
    });
  } catch (err) {
    const text = String((err as Error).message).toLowerCase();
    const failure = classifyYtDlp(text);
    // Antes que auth: un 503 de la API no es una cookie ausente.
    if (failure === "transient") throw botError("clip_failed", "Could not download the file.", err);
    if (/\blive (?:event|stream)\b|\bis live\b|\bpremiere?s?\b/.test(text)) {
      throw botError("clip_live", "Cannot clip live streams.", err);
    }
    if (/\b403\b|\bforbidden\b|no video formats|unable to download api page|sign in|cookie/.test(text)) {
      throw botError("clip_permanent", "YouTube requested cookies.", err);
    }
    if (/requested format is not available/.test(text)) {
      throw botError("clip_permanent", "YouTube did not provide that format.", err);
    }
    if (failure === "permanent") throw botError("clip_permanent", "Could not download the file.", err);
    throw botError("clip_failed", "Could not download the file.", err);
  }
}

const clock = (total: number) => {
  const totalMs = Math.round(Math.max(0, total) * 1000);
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  const frac = ms ? `.${String(ms).padStart(3, "0").replace(/0+$/, "")}` : "";
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}${frac}`;
};

async function findOutput(dir: string, kind: MediaKind) {
  let found: string | null = null;
  let size = 0;
  for (const name of await readdir(dir)) {
    if (!name.startsWith("clip.") || name.endsWith(".part") || name.endsWith(".ytdl")) continue;
    const path = join(dir, name);
    const info = await stat(path);
    if (info.isFile() && info.size > size) {
      found = path;
      size = info.size;
    }
  }
  if (!found) throw botError("clip_failed", `Could not download the ${kind}.`);
  return found;
}

const isFatalExec = (err: unknown) => {
  const failure = err as { code?: unknown; killed?: unknown };
  return failure.code === "ENOENT" || failure.code === "ETIMEDOUT" || Boolean(failure.killed);
};

const localSize = async (input: string) =>
  /^https?:\/\//i.test(input) ? Infinity : (await stat(input)).size;

type VideoStream = MediaStream & { width: number; height: number };

async function probe(file: string, inputArgs: string[] = []) {
  try {
    const data = await probeMedia(file, inputArgs);
    const video = data.streams?.find(
      (stream): stream is VideoStream =>
        stream.codec_type === "video" && Boolean(stream.width && stream.height) && !stream.disposition?.attached_pic,
    );
    const audio = data.streams?.find((stream) => stream.codec_type === "audio");
    const duration = Number(data.format?.duration);
    if (!Number.isFinite(duration) || duration <= 0) return null;
    return { video, audio, duration, format: data.format?.format_name, brand: data.format?.tags?.major_brand };
  } catch (err) {
    if (isFatalExec(err)) throw err;
    return null;
  }
}

type WindowOpts = { kind: MediaKind; maxSeconds: number; trimTo?: number; tooLong: string };

function clipWindow(duration: number, range: Range | null | undefined, { kind, maxSeconds, trimTo, tooLong }: WindowOpts) {
  const start = range?.start ?? 0;
  const trim = !range && trimTo !== undefined && duration > trimTo;
  const end = range ? Math.min(range.end, duration) : trim ? trimTo : duration;
  if (end <= start) throw botError("clip_range", `The range exceeds the ${kind}.`);
  const length = end - start;
  const requested = range ? rangeLength(range) : trimTo ?? duration;
  if (requested > maxSeconds) throw botError("clip_long", tooLong);
  return { start, end, length, trim };
}

type Tracks = { copyVideo: boolean; copyAudio: boolean; bitrate?: number; crop?: Crop; inputArgs?: string[] };

function httpInputArgs(headers?: Record<string, string>) {
  const merged: Record<string, string> = { "User-Agent": USER_AGENT, ...headers };
  const lines = Object.entries(merged)
    .filter(([k, v]) => !/[\r\n]/.test(k) && !/[\r\n]/.test(v))
    .map(([k, v]) => `${k}: ${v}`)
    .join("\r\n");
  return ["-max_redirects", "0", ...(lines ? ["-headers", `${lines}\r\n`] : [])];
}

function runVideo(
  input: string, output: string, start: number, length: number, height: number, crf: number,
  video: VideoStream, audio: MediaStream | undefined, tracks: Tracks,
) {
  const sourceShort = Math.min(video.width, video.height);
  const target = Math.max(2, Math.floor(Math.min(height, sourceShort) / 2) * 2);
  const scale = video.width < video.height ? `scale=${target}:-2` : `scale=-2:${target}`;
  const filters = tracks.crop
    ? [
        "scale='trunc(iw*if(gt(sar,0),sar,1)/2)*2':ih", "setsar=1",
        cropFilter(tracks.crop.ratio, tracks.crop.focus),
        `scale='if(lt(iw,ih),trunc(min(iw,${height})/2)*2,-2)':'if(lt(iw,ih),-2,trunc(min(ih,${height})/2)*2)'`,
      ].join(",")
    : scale;
  const vCodec = tracks.copyVideo
    ? ["-c:v", "copy"]
    : [
        "-vf", filters, "-c:v", "libx264", "-preset", "veryfast",
        ...(tracks.bitrate
          ? ["-b:v", `${tracks.bitrate}k`, "-maxrate", `${tracks.bitrate}k`, "-bufsize", `${tracks.bitrate * 2}k`]
          : ["-crf", String(crf)]),
        "-pix_fmt", "yuv420p",
      ];
  return ffmpeg([
    ...(tracks.inputArgs ?? []), ...(start > 0 ? ["-ss", String(start)] : []),
    "-i", input, "-t", String(length), "-map", `0:${video.index}`,
    ...(audio ? ["-map", `0:${audio.index}`] : []),
    ...vCodec,
    ...(!audio ? ["-an"] : tracks.copyAudio ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "96k"]),
    "-movflags", "+faststart", output,
  ], 180_000);
}

async function renderVideo(
  input: string, output: string, start: number, length: number, height: number, crf: number,
  video: VideoStream, audio: MediaStream | undefined, tracks: Tracks,
) {
  const attempt = async (plan: Tracks) => {
    await runVideo(input, output, start, length, height, crf, video, audio, plan);
    return (await stat(output)).size;
  };
  try {
    return await attempt(tracks);
  } catch (err) {
    if (isFatalExec(err) || (!tracks.copyVideo && !tracks.copyAudio)) throw err;
    // Una sola recuperación: receta conocida, codificando las pistas presentes.
    return await attempt({ ...tracks, copyVideo: false, copyAudio: false });
  }
}

type AudioFormat = { ext: string; mimetype: string; args: string[] };
type AudioOutput = { maxBytes?: number; maxSeconds?: number; opus?: boolean };

const AUDIO_FORMATS: Record<string, AudioFormat> = {
  aac: { ext: "m4a", mimetype: "audio/mp4", args: ["-c:a", "copy", "-movflags", "+faststart"] },
  opus: { ext: "ogg", mimetype: "audio/ogg; codecs=opus", args: ["-c:a", "copy", "-f", "ogg"] },
  mp3: { ext: "mp3", mimetype: "audio/mpeg", args: ["-c:a", "copy", "-f", "mp3"] },
};

const sameContainer = (format: string | undefined, ext: string) => {
  if (!format) return false;
  const names = format.split(",");
  if (ext === "m4a") return names.some((name) => name === "mp4" || name === "m4a" || name === "mov");
  return names.includes(ext);
};

const processAudio = (
  input: string, output: string, start: number, length: number,
  audio: MediaStream, args: string[], inputArgs: string[] = [],
) =>
  ffmpeg([
    ...inputArgs, ...(start > 0 ? ["-ss", String(start)] : []),
    "-i", input, "-t", String(length), "-map", `0:${audio.index}`, ...args, output,
  ], 180_000);

const encodeArgs = (bitrate: string) => ["-c:a", "aac", "-b:a", bitrate, "-ar", "44100", "-movflags", "+faststart"];
const sizeLimit = (maxBytes: number) => `${(maxBytes / 1048576).toFixed(1).replace(/\.0$/, "")} MB`;
const tooLarge = (maxBytes: number) => botError("clip_large", `The file exceeds ${sizeLimit(maxBytes)}.`);

async function audioFile(
  input: string, outputBase: string, range?: Range | null, maxLength = MAX_AUDIO_SECONDS,
  trimToMax = false, { maxBytes = MAX_MEDIA_BYTES, opus = false }: AudioOutput = {}, inputArgs: string[] = [],
): Promise<Media> {
  const info = await probe(input, inputArgs);
  if (!info?.audio) throw botError("clip_no_audio", "That link has no audio.");
  const { duration, audio, video, format } = info;
  const { start, length, trim } = clipWindow(duration, range, {
    kind: "audio", maxSeconds: maxLength, trimTo: trimToMax ? maxLength : undefined, tooLong: `Maximum ${maxLength / 60} min.`,
  });
  const inputSize = await localSize(input);
  const target = !opus || audio.codec_name === "opus" ? AUDIO_FORMATS[audio.codec_name] : undefined;
  if (!video && !range && !trim && target && sameContainer(format, target.ext) && Number.isFinite(inputSize) && inputSize <= maxBytes) {
    return { data: await readFile(input), mimetype: target.mimetype };
  }
  if (target) {
    const output = `${outputBase}.${target.ext}`;
    try {
      await processAudio(input, output, start, length, audio, target.args, inputArgs);
      if ((await stat(output)).size <= maxBytes) return { data: await readFile(output), mimetype: target.mimetype };
    } catch (err) {
      if (isFatalExec(err)) throw err;
      // Si falla la copia de la pista, se codifica en el formato de salida.
    }
  }
  const formatOutput = AUDIO_FORMATS[opus ? "opus" : "aac"]!;
  const output = `${outputBase}.${formatOutput.ext}`;
  const bitrate = Math.min(opus ? 96 : 160, Math.floor((maxBytes * 8 * 0.9) / length / 1000));
  if (bitrate < 24) throw tooLarge(maxBytes);
  const args = opus ? ["-c:a", "libopus", "-b:a", `${bitrate}k`, "-ar", "48000", "-f", "ogg"] : encodeArgs(`${bitrate}k`);
  await processAudio(input, output, start, length, audio, args, inputArgs);
  if ((await stat(output)).size > maxBytes) throw tooLarge(maxBytes);
  return { data: await readFile(output), mimetype: formatOutput.mimetype };
}

async function videoFile(
  input: string, output: string, range?: Range | null, clippedSeconds?: number,
  maxBytes = MAX_MEDIA_BYTES, crop?: Crop, inputArgs: string[] = [],
): Promise<Media> {
  const info = await probe(input, inputArgs);
  if (!info?.video) throw botError("clip_no_video", "That link has no video.");
  const { video, audio, duration, format, brand } = info;
  const isClip = Boolean(range) || clippedSeconds !== undefined;
  const { start, length, trim } = clipWindow(duration, range, {
    kind: "video",
    maxSeconds: isClip ? MAX_CLIP_SECONDS : MAX_VIDEO_SECONDS,
    trimTo: clippedSeconds,
    tooLong: isClip ? "Maximum 60 s." : "Maximum 3 min; use !clip.",
  });
  const target = isClip || duration <= MAX_CLIP_SECONDS ? 720 : 480;
  const inputSize = await localSize(input);
  const videoApt = video.codec_name === "h264" && (video.pix_fmt === "yuv420p" || video.pix_fmt === "yuvj420p");
  const audioApt = !audio || audio.codec_name === "aac";
  const videoFits = Math.min(video.width, video.height) <= target;
  const mp4 = Boolean(format?.split(",").includes("mp4"));
  if (!crop && !range && !trim && mp4 && brand?.trim() !== "qt" && videoApt && videoFits && audioApt && Number.isFinite(inputSize) && inputSize <= maxBytes) {
    return { data: await readFile(input), mimetype: "video/mp4" };
  }
  const tracks: Tracks = range || trim
    ? { copyVideo: false, copyAudio: false, crop, inputArgs }
    : { copyVideo: !crop && videoApt && videoFits, copyAudio: Boolean(audio) && audioApt, crop, inputArgs };
  const crf = target >= 720 ? 28 : 30;
  let size = await renderVideo(input, output, start, length, target, crf, video, audio, tracks);
  if (size > maxBytes) {
    const videoRate = Number(video.bit_rate);
    const videoBytes = Number.isFinite(videoRate) && videoRate > 0 ? (videoRate * duration) / 8 : null;
    const audioRate = Number(audio?.bit_rate);
    const audioBytes = Number.isFinite(audioRate) && audioRate > 0 ? (audioRate * duration) / 8 : null;
    const videoTooBig = videoBytes !== null && videoBytes >= maxBytes;
    const audioTooBig = audioBytes !== null && audioBytes >= maxBytes;
    if (!videoTooBig && audio && tracks.copyVideo && tracks.copyAudio) {
      // Si el video cabe, pero el audio lo empuja fuera del límite, se reduce solo el audio.
      size = await renderVideo(input, output, start, length, target, crf, video, audio, {
        copyVideo: true, copyAudio: false, inputArgs,
      });
    }
    if (size > maxBytes) {
      // Un solo intento con presupuesto por duración: si no cabe, el medio es inviable.
      const totalKbps = (maxBytes * 8 * 0.9) / length / 1000;
      const sourceAudioKbps = Number.isFinite(audioRate) && audioRate > 0 ? audioRate / 1000 : 128;
      const copyAudio = !range && !trim && Boolean(audio) && audioApt && !audioTooBig && sourceAudioKbps <= totalKbps * 0.3;
      const audioKbps = !audio ? 0 : copyAudio ? sourceAudioKbps : 96;
      const budget = Math.floor(totalKbps - audioKbps - 8);
      if (budget < 64) throw tooLarge(maxBytes);
      size = await renderVideo(input, output, start, length, target >= 720 ? 480 : 360, 34, video, audio, {
        copyVideo: false, copyAudio, bitrate: budget, crop, inputArgs,
      });
    }
    if (size > maxBytes) throw tooLarge(maxBytes);
  }
  return { data: await readFile(output), mimetype: "video/mp4" };
}

async function youtubeInfo(url: string, dir: string) {
  const file = join(dir, "info.json");
  const json = await ytdlpRun(["--dump-single-json", url], 60_000);
  await writeFile(file, json);
  const data = JSON.parse(json) as { duration?: unknown; width?: unknown; height?: unknown };
  const value = (input: unknown) => {
    const number = Number(input);
    return Number.isFinite(number) && number > 0 ? number : null;
  };
  return { file, duration: value(data.duration), width: value(data.width), height: value(data.height) };
}

const downloadArgs = (dir: string) => ["--concurrent-fragments", "4", "-o", join(dir, "clip.%(ext)s")];

async function downloadYoutube(
  url: string, dir: string, kind: MediaKind, range: Range | null | undefined,
  argsFor: (info: Awaited<ReturnType<typeof youtubeInfo>> | null) => string[], maxFull: number, tooLong: string,
) {
  const info = range ? null : await youtubeInfo(url, dir);
  if (info?.duration && info.duration > maxFull) throw botError("clip_long", tooLong);
  const source = range
    ? ["--download-sections", `*${clock(range.start)}-${clock(range.end)}`, url]
    : ["--load-info-json", info!.file];
  await ytdlpRun([...argsFor(info), ...downloadArgs(dir), ...source]);
  return findOutput(dir, kind).catch(async (err) => {
    if (range) {
      const meta = await youtubeInfo(url, dir).catch(() => null);
      if (meta?.duration && range.start >= meta.duration) throw botError("clip_range", `The range exceeds the ${kind}.`);
    }
    throw err;
  });
}

async function youtubeVideo(url: string, range?: Range | null, maxBytes = MAX_MEDIA_BYTES, crop?: Crop): Promise<Media> {
  const length = range ? rangeLength(range) : undefined;
  if (length !== undefined && length > MAX_CLIP_SECONDS) throw botError("clip_long", "Maximum 60 s.");
  return withTemp(async (dir) => {
    const file = await downloadYoutube(url, dir, "video", range, (info) => {
      if (range) {
        return [
          "-S", "proto:m3u8", "-f", "bv*[height<=720]+ba/b[height<=720]/best",
          "--force-keyframes-at-cuts", "--downloader-args", "ffmpeg_o:-preset veryfast", "--merge-output-format", "mp4",
        ];
      }
      const maxHeight = info?.duration && info.duration <= MAX_CLIP_SECONDS ? 720 : 480;
      const portrait = Boolean(info?.width && info.height && info.height > info.width);
      const filter = `${portrait ? "width" : "height"}<=${maxHeight}`;
      return ["-f", `bv*[${filter}]+ba/b[${filter}]/best`, "--merge-output-format", "mp4"];
    }, MAX_VIDEO_SECONDS, "Maximum 3 min; use !clip.");
    return videoFile(file, join(dir, "out.mp4"), null, length, maxBytes, crop);
  });
}

async function youtubeAudio(url: string, range?: Range | null, options?: AudioOutput): Promise<Media> {
  const maxSeconds = options?.maxSeconds ?? MAX_AUDIO_SECONDS;
  const requested = range ? rangeLength(range) : null;
  if (requested !== null && requested > maxSeconds) throw botError("clip_long", `Maximum ${maxSeconds / 60} min.`);
  return withTemp(async (dir) => {
    const file = await downloadYoutube(
      url, dir, "audio", range,
      () => ["-f", options?.opus ? "bestaudio[acodec=opus]/bestaudio/best" : "bestaudio[ext=m4a]/bestaudio/best"],
      maxSeconds, `Maximum ${maxSeconds / 60} min.`,
    );
    return audioFile(file, join(dir, "out"), null, requested ?? maxSeconds, requested !== null, options);
  });
}

type MediaOutput = AudioOutput & { kind: MediaKind; range?: Range | null; crop?: Crop };
type MediaInput = { load: () => Promise<Media> } | { youtube: string } | LinkItem[];

export async function convertMedia(source: MediaInput, output: MediaOutput): Promise<Media> {
  const { kind, range, maxBytes, crop } = output;
  const video = kind === "video";
  if ("youtube" in source) {
    return video ? youtubeVideo(source.youtube, range, maxBytes, crop) : youtubeAudio(source.youtube, range, output);
  }
  const transcode = (input: string, dir: string, inputArgs: string[] = []) =>
    video
      ? videoFile(input, join(dir, "out.mp4"), range, undefined, maxBytes, crop, inputArgs)
      : audioFile(input, join(dir, "out"), range, output.maxSeconds, false, output, inputArgs);
  const convert = (media: Media) => withTemp(async (dir) => {
    const input = join(dir, "input");
    await writeFile(input, media.data);
    return transcode(input, dir);
  });
  if ("load" in source) return convert(await source.load());
  const wrong = video ? "clip_no_video" : "clip_no_audio";
  for (const item of source) {
    const target = video ? item : item.audio ?? item;
    if (range && "url" in target) {
      const remote = await probeRemoteMedia(target.url, target.hosts, target.headers).catch((err) => {
        if ((err as { code?: string } | null)?.code === "link_http") return null;
        throw err;
      });
      if (remote?.type.startsWith("image/")) continue;
      if (remote?.acceptRanges && (remote.size === null || remote.size > LINK_MEDIA_BYTES)) {
        try {
          return await withTemp((dir) => transcode(remote.url, dir, httpInputArgs(target.headers)));
        } catch (err) {
          if ((err as { code?: string }).code !== wrong) throw err;
          continue;
        }
      }
    }
    const media = await linkMedia(target, kind);
    try {
      return await convert(media);
    } catch (err) {
      if ((err as { code?: string }).code !== wrong) throw err;
    }
  }
  throw botError(wrong, video ? "That link has no video." : "That link has no audio.");
}
