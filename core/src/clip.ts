import { accessSync, constants } from "fs";
import { readdir, readFile, stat, writeFile, copyFile, chmod } from "fs/promises";
import { join } from "path";
import { botError } from "./errors.ts";
import { findLink, linkMedia, type LinkItem, type MediaKind } from "./links/index.ts";
import { classifyYtDlp } from "./links/ytdlp.ts";
import { log } from "./log.ts";
import { run, withTemp } from "./exec.ts";
import { probeMedia, type Media, type MediaStream } from "./media.ts";
import { cropFilter, type Crop } from "./webp.ts";

export const MAX_MEDIA_BYTES = 15 * 1024 * 1024;
export const MAX_VIDEO_SECONDS = 180;
export const MAX_CLIP_SECONDS = 60;
export const MAX_AUDIO_SECONDS = 600;

export type Range = { start: number; end: number };
export const rangeLength = ({ start, end }: Range) => Math.round((end - start) * 1000) / 1000;

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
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

function youtubeUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "youtube.com" && host !== "youtu.be" && !host.endsWith(".youtube.com")) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  let id = "";
  if (host === "youtu.be") id = parts[0] ?? "";
  else if (parts[0] === "watch") id = url.searchParams.get("v") ?? "";
  else if (parts[0] === "shorts" || parts[0] === "live" || parts[0] === "embed") id = parts[1] ?? "";
  return YOUTUBE_ID.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
}

function findYoutube(text: string) {
  for (const [raw] of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    const found = youtubeUrl(raw.replace(/[).,;!?'"…]+$/, ""));
    if (found) return found;
  }
  return null;
}

export function findMediaLink(text: string) {
  const youtube = findYoutube(text);
  return youtube ? { youtube } : findLink(text);
}

const ytdlp = () => {
  const python = process.env.YTDLP_PYTHON;
  return python
    ? { command: python, prefix: ["-m", "yt_dlp"] }
    : { command: process.env.YT_DLP || "yt-dlp", prefix: [] };
};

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
    "--ignore-config",
    "--no-playlist",
    "--quiet",
    "--no-warnings",
    "--no-progress",
    "--no-check-formats",
    "--socket-timeout",
    "15",
    "--retries",
    "2",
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
  const { command, prefix } = ytdlp();
  const cookies = cookiesFile();
  const base = commonArgs(cookies);
  const execute = (extra: string[] = []) => run(command, [...prefix, ...extra, ...base, ...args], timeout);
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
  const value = Math.max(0, total);
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const secs = value - hours * 3600 - minutes * 60;
  const text = secs.toFixed(3).replace(/\.?0+$/, "").padStart(2, "0");
  return `${hours}:${String(minutes).padStart(2, "0")}:${text}`;
};

async function findOutput(dir: string, kind: "audio" | "video") {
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

type VideoStream = MediaStream & { width: number; height: number };

async function probe(file: string) {
  try {
    const data = await probeMedia(file);
    const video = data.streams?.find(
      (stream): stream is VideoStream =>
        stream.codec_type === "video" &&
        Boolean(stream.width && stream.height) &&
        !stream.disposition?.attached_pic,
    );
    const audio = data.streams?.find((stream) => stream.codec_type === "audio");
    const duration = Number(data.format?.duration);
    if (!Number.isFinite(duration) || duration <= 0) return null;
    return { video, audio, duration, format: data.format?.format_name, brand: data.format?.tags?.major_brand };
  } catch (err) {
    const failure = err as { code?: unknown; killed?: unknown };
    if (failure.code === "ENOENT" || failure.killed) throw err;
    return null;
  }
}

type Tracks = { copyVideo: boolean; copyAudio: boolean; bitrate?: number; crop?: Crop };

function runVideo(
  input: string,
  output: string,
  start: number,
  length: number,
  height: number,
  crf: number,
  video: VideoStream,
  audio: MediaStream | undefined,
  tracks: Tracks,
) {
  const sourceShort = Math.min(video.width, video.height);
  const target = Math.max(2, Math.floor(Math.min(height, sourceShort) / 2) * 2);
  const scale = video.width < video.height ? `scale=${target}:-2` : `scale=-2:${target}`;
  const filters = tracks.crop
    ? [
        "scale='trunc(iw*if(gt(sar,0),sar,1)/2)*2':ih",
        "setsar=1",
        cropFilter(tracks.crop.ratio, tracks.crop.focus),
        `scale='if(lt(iw,ih),trunc(min(iw,${height})/2)*2,-2)':'if(lt(iw,ih),-2,trunc(min(ih,${height})/2)*2)'`,
      ].join(",")
    : scale;
  return run(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-y",
      ...(start > 0 ? ["-ss", String(start)] : []),
      "-i",
      input,
      "-t",
      String(length),
      "-map",
      `0:${video.index}`,
      ...(audio ? ["-map", `0:${audio.index}`] : []),
      ...(tracks.copyVideo
        ? ["-c:v", "copy"]
        : tracks.bitrate
          ? [
              "-vf", filters,
              "-c:v", "libx264",
              "-preset", "veryfast",
              "-b:v", `${tracks.bitrate}k`,
              "-maxrate", `${tracks.bitrate}k`,
              "-bufsize", `${tracks.bitrate * 2}k`,
              "-pix_fmt", "yuv420p",
            ]
          : ["-vf", filters, "-c:v", "libx264", "-preset", "veryfast", "-crf", String(crf), "-pix_fmt", "yuv420p"]),
      ...(!audio ? ["-an"] : tracks.copyAudio ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "96k"]),
      "-movflags",
      "+faststart",
      output,
    ],
    180_000,
  );
}

async function renderVideo(
  input: string,
  output: string,
  start: number,
  length: number,
  height: number,
  crf: number,
  video: VideoStream,
  audio: MediaStream | undefined,
  tracks: Tracks,
) {
  const attempt = async (plan: Tracks) => {
    await runVideo(input, output, start, length, height, crf, video, audio, plan);
    return (await stat(output)).size;
  };
  try {
    return await attempt(tracks);
  } catch (err) {
    const failure = err as { code?: unknown; killed?: unknown };
    if (failure.code === "ENOENT" || failure.code === "ETIMEDOUT" || failure.killed) throw err;
    if (!tracks.copyVideo && !tracks.copyAudio) throw err;
    // Una sola recuperación: receta conocida, codificando las pistas presentes.
    return await attempt({ ...tracks, copyVideo: false, copyAudio: false });
  }
}

type AudioFormat = { ext: string; mimetype: string; args: string[] };
type AudioOutput = { maxBytes?: number; opus?: boolean };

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

async function processAudio(
  input: string,
  output: string,
  start: number,
  length: number,
  audio: MediaStream,
  args: string[],
) {
  await run(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-y",
      ...(start > 0 ? ["-ss", String(start)] : []),
      "-i",
      input,
      "-t",
      String(length),
      "-map",
      `0:${audio.index}`,
      ...args,
      output,
    ],
    180_000,
  );
}

const encodeArgs = (bitrate: string) => [
  "-c:a",
  "aac",
  "-b:a",
  bitrate,
  "-ar",
  "44100",
  "-movflags",
  "+faststart",
];

const sizeLimit = (maxBytes: number) =>
  `${(maxBytes / 1048576).toFixed(1).replace(/\.0$/, "")} MB`;
const tooLarge = (maxBytes: number) =>
  botError("clip_large", `The file exceeds ${sizeLimit(maxBytes)}.`);

async function audioFile(
  input: string,
  outputBase: string,
  range?: Range | null,
  maxLength = MAX_AUDIO_SECONDS,
  trimTo?: number,
  { maxBytes = MAX_MEDIA_BYTES, opus = false }: AudioOutput = {},
): Promise<Media> {
  const info = await probe(input);
  if (!info?.audio) throw botError("clip_no_audio", "That link has no audio.");
  const { duration, audio, video, format } = info;
  const start = range ? range.start : 0;
  const trim = !range && trimTo !== undefined && duration > maxLength;
  const end = range ? Math.min(range.end, duration) : trim ? Math.min(trimTo!, duration) : duration;
  if (end <= start) throw botError("clip_range", "The range exceeds the audio.");
  const length = end - start;
  if (range ? rangeLength(range) > maxLength : length > maxLength) {
    throw botError("clip_long", "Maximum 10 min.");
  }
  const inputSize = (await stat(input)).size;
  const target = !opus || audio.codec_name === "opus" ? AUDIO_FORMATS[audio.codec_name] : undefined;
  if (!video && !range && !trim && target && sameContainer(format, target.ext) && inputSize <= maxBytes) {
    return { data: await readFile(input), mimetype: target.mimetype };
  }
  if (target) {
    const output = `${outputBase}.${target.ext}`;
    try {
      await processAudio(input, output, start, length, audio, target.args);
      if ((await stat(output)).size <= maxBytes) {
        return { data: await readFile(output), mimetype: target.mimetype };
      }
    } catch {
      // Si falla la copia de la pista, se codifica en el formato de salida.
    }
  }
  const formatOutput = AUDIO_FORMATS[opus ? "opus" : "aac"]!;
  const output = `${outputBase}.${formatOutput.ext}`;
  const bitrate = Math.min(opus ? 96 : 160, Math.floor((maxBytes * 8 * 0.9) / length / 1000));
  if (bitrate < 24) throw tooLarge(maxBytes);
  const args = opus ? ["-c:a", "libopus", "-b:a", `${bitrate}k`, "-ar", "48000", "-f", "ogg"] : encodeArgs(`${bitrate}k`);
  await processAudio(input, output, start, length, audio, args);
  if ((await stat(output)).size > maxBytes) throw tooLarge(maxBytes);
  return { data: await readFile(output), mimetype: formatOutput.mimetype };
}

async function videoFile(
  input: string,
  output: string,
  range?: Range | null,
  clippedSeconds?: number,
  maxBytes = MAX_MEDIA_BYTES,
  crop?: Crop,
): Promise<Media> {
  const info = await probe(input);
  if (!info?.video) throw botError("clip_no_video", "That link has no video.");
  const { video, audio, duration, format, brand } = info;
  const start = range?.start ?? 0;
  const requested = clippedSeconds;
  const trim = requested !== undefined && duration > requested;
  const end = range ? Math.min(range.end, duration) : trim ? Math.min(requested!, duration) : duration;
  if (end <= start) throw botError("clip_range", "The range exceeds the video.");
  const length = end - start;
  const isClip = Boolean(range) || requested !== undefined;
  if (range) {
    if (rangeLength(range) > MAX_CLIP_SECONDS) throw botError("clip_long", "Maximum 60 s.");
  } else if (requested !== undefined) {
    if (requested > MAX_CLIP_SECONDS) throw botError("clip_long", "Maximum 60 s.");
  } else if (duration > MAX_VIDEO_SECONDS) {
    throw botError("clip_long", "Maximum 3 min; use !clip.");
  }
  const target = isClip || duration <= MAX_CLIP_SECONDS ? 720 : 480;
  const inputSize = (await stat(input)).size;
  const videoApt = video.codec_name === "h264" && (video.pix_fmt === "yuv420p" || video.pix_fmt === "yuvj420p");
  const audioApt = !audio || audio.codec_name === "aac";
  const videoFits = Math.min(video.width, video.height) <= target;
  const mp4 = Boolean(format?.split(",").includes("mp4"));
  if (!crop && !range && !trim && mp4 && brand?.trim() !== "qt" && videoApt && videoFits && audioApt && inputSize <= maxBytes) {
    return { data: await readFile(input), mimetype: "video/mp4" };
  }
  const tracks: Tracks = range || trim
    ? { copyVideo: false, copyAudio: false, crop }
    : { copyVideo: !crop && videoApt && videoFits, copyAudio: Boolean(audio) && audioApt, crop };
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
        copyVideo: true,
        copyAudio: false,
      });
    }
    if (size > maxBytes) {
      // Un solo intento con presupuesto por duración: si no cabe, el medio es inviable.
      const totalKbps = (maxBytes * 8 * 0.9) / length / 1000;
      const sourceAudioKbps = Number.isFinite(audioRate) && audioRate > 0 ? audioRate / 1000 : 128;
      const copyAudio =
        !range &&
        !trim &&
        Boolean(audio) &&
        audioApt &&
        !audioTooBig &&
        sourceAudioKbps <= totalKbps * 0.3;
      const audioKbps = !audio ? 0 : copyAudio ? sourceAudioKbps : 96;
      const budget = Math.floor(totalKbps - audioKbps - 8);
      if (budget < 64) throw tooLarge(maxBytes);
      size = await renderVideo(input, output, start, length, target >= 720 ? 480 : 360, 34, video, audio, {
        copyVideo: false,
        copyAudio,
        bitrate: budget,
        crop,
      });
    }
    if (size > maxBytes) {
      throw tooLarge(maxBytes);
    }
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

const downloadArgs = (dir: string) => [
  "--concurrent-fragments",
  "4",
  "-o",
  join(dir, "clip.%(ext)s"),
];

async function youtubeVideo(url: string, range?: Range | null, maxBytes = MAX_MEDIA_BYTES, crop?: Crop): Promise<Media> {
  const length = range ? rangeLength(range) : undefined;
  if (length !== undefined && length > MAX_CLIP_SECONDS) throw botError("clip_long", "Maximum 60 s.");
  return withTemp(async (dir) => {
    const outputArgs = ["--merge-output-format", "mp4", ...downloadArgs(dir)];
    if (range) {
      await ytdlpRun([
        "-S",
        "proto:m3u8",
        "-f",
        "bv*[height<=720]+ba/b[height<=720]/best",
        ...outputArgs,
        "--download-sections",
        `*${clock(range.start)}-${clock(range.end)}`,
        "--force-keyframes-at-cuts",
        "--downloader-args",
        "ffmpeg_o:-preset veryfast",
        url,
      ]);
    } else {
      const info = await youtubeInfo(url, dir);
      if (info.duration && info.duration > MAX_VIDEO_SECONDS) {
        throw botError("clip_long", "Maximum 3 min; use !clip.");
      }
      const maxHeight = info.duration && info.duration <= MAX_CLIP_SECONDS ? 720 : 480;
      const portrait = Boolean(info.width && info.height && info.height > info.width);
      const filter = `${portrait ? "width" : "height"}<=${maxHeight}`;
      const format = `bv*[${filter}]+ba/b[${filter}]/best`;
      await ytdlpRun(["--load-info-json", info.file, "-f", format, ...outputArgs]);
    }
    return videoFile(await findOutput(dir, "video"), join(dir, "out.mp4"), null, length, maxBytes, crop);
  });
}

async function youtubeAudio(url: string, range?: Range | null, options?: AudioOutput): Promise<Media> {
  const selection = ["-f", options?.opus ? "bestaudio[acodec=opus]/bestaudio/best" : "bestaudio[ext=m4a]/bestaudio/best"];
  const requested = range ? rangeLength(range) : null;
  if (requested !== null && requested > MAX_AUDIO_SECONDS) {
    throw botError("clip_long", "Maximum 10 min.");
  }
  return withTemp(async (dir) => {
    const info = range ? null : await youtubeInfo(url, dir);
    if (info?.duration && info.duration > MAX_AUDIO_SECONDS) throw botError("clip_long", "Maximum 10 min.");
    const source = range
      ? ["--download-sections", `*${clock(range.start)}-${clock(range.end)}`, url]
      : ["--load-info-json", info!.file];
    await ytdlpRun([...selection, ...downloadArgs(dir), ...source]);
    const file = await findOutput(dir, "audio");
    return audioFile(file, join(dir, "out"), null, requested ?? MAX_AUDIO_SECONDS, requested ?? undefined, options);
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
  const convert = (media: Media) => withTemp(async (dir) => {
    const input = join(dir, "input");
    await writeFile(input, media.data);
    return video
      ? videoFile(input, join(dir, "out.mp4"), range, undefined, maxBytes, crop)
      : audioFile(input, join(dir, "out"), range, MAX_AUDIO_SECONDS, undefined, output);
  });
  if ("load" in source) return convert(await source.load());
  const wrong = video ? "clip_no_video" : "clip_no_audio";
  for (const item of source) {
    const media = await linkMedia(video ? item : item.audio ?? item, kind);
    try {
      return await convert(media);
    } catch (err) {
      if ((err as { code?: string }).code !== wrong) throw err;
    }
  }
  throw botError(wrong, video ? "That link has no video." : "That link has no audio.");
}
