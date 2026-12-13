import { readFile, stat, writeFile } from "fs/promises";
import { join } from "path";
import { botError } from "./errors.ts";
import { ffmpeg, withTemp } from "./exec.ts";
import { probeMedia, type Media } from "./media.ts";

// Límites de la plataforma que recibe el WebP
export type Profile = {
  size: number;
  seconds: number;
  fps: number;
  bytes: { animated: number; still: number };
  // Exige un lienzo size×size exacto en la salida
  fixedCanvas?: boolean;
  // Duración mínima por fotograma animado; ausente = sin mínimo
  minFrameMs?: number;
};
export type Ratio = [number, number];
export type Focus = [number, number];
export type Crop = { ratio: Ratio; focus?: Focus };

export function parseRatio(value: string | null | undefined): Ratio | undefined {
  const match = value?.trim().match(/^([1-9]\d?):([1-9]\d?)$/);
  return match ? [Number(match[1]), Number(match[2])] : undefined;
}

const FOCUS_WORDS: Record<string, number> = { arriba: 0, centro: 0.5, abajo: 1 };

// Acepta las mismas formas que el texto de WhatsApp: palabra o porcentaje 0-100.
export function parseFocus(value: string | null | undefined): Focus | undefined {
  const clean = value?.trim().toLowerCase();
  if (!clean) return undefined;
  const word = FOCUS_WORDS[clean];
  if (typeof word === "number") return [0.5, word];
  const percent = clean.match(/^\[?(\d{1,3})%?\]?$/);
  return percent ? [0.5, Math.min(100, Math.max(0, Number(percent[1]))) / 100] : undefined;
}
type WebpInfo = {
  width: number;
  height: number;
  seconds: number;
  animated: boolean;
  hasAlpha: boolean;
  minFrameMs: number;
};

type MediaProbe = {
  width: number;
  height: number;
  fps: number;
  sar: number;
  animated: boolean;
  isVideo: boolean;
  hasAlpha: boolean;
  hasAudio: boolean;
  audioCodec: string;
  duration: number;
};

const PARALLEL = 4;
const waiters: (() => void)[] = [];
let active = 0;

export async function withStickerEncodingSlot<T>(task: () => Promise<T>) {
  if (active < PARALLEL) active++;
  else await new Promise<void>((resolve) => waiters.push(resolve));
  try {
    return await task();
  } finally {
    const next = waiters.shift();
    if (next) next();
    else active--;
  }
}

// ffprobe no informa la duración ni las dimensiones de un WebP animado de forma uniforme: se leen los chunks RIFF
export function webpInfo(data: Buffer): WebpInfo | null {
  if (
    data.length < 16 ||
    data.toString("ascii", 0, 4) !== "RIFF" ||
    data.toString("ascii", 8, 12) !== "WEBP"
  ) {
    return null;
  }
  let width = 0;
  let height = 0;
  let ms = 0;
  let frames = 0;
  let minFrameMs = Infinity;
  let hasAnimFlag = false;
  let hasAlpha = false;
  let at = 12;
  while (at + 8 <= data.length) {
    const tag = data.toString("ascii", at, at + 4);
    const size = data.readUInt32LE(at + 4);
    const payload = at + 8;
    if (payload + size > data.length) break;
    if (tag === "VP8X" && size >= 10) {
      const flags = data[payload]!;
      hasAnimFlag = (flags & 0x02) !== 0;
      hasAlpha = (flags & 0x10) !== 0;
      width = data.readUIntLE(payload + 4, 3) + 1;
      height = data.readUIntLE(payload + 7, 3) + 1;
    } else if (tag === "VP8 " && size >= 10 && !width && data[payload + 3] === 0x9d && data[payload + 4] === 0x01 && data[payload + 5] === 0x2a) {
      width = data.readUInt16LE(payload + 6) & 0x3fff;
      height = data.readUInt16LE(payload + 8) & 0x3fff;
    } else if (tag === "VP8L" && size >= 5 && !width && data[payload] === 0x2f) {
      const bits = data.readUInt32LE(payload + 1);
      width = (bits & 0x3fff) + 1;
      height = ((bits >> 14) & 0x3fff) + 1;
      hasAlpha = ((bits >> 28) & 1) !== 0;
    } else if (tag === "ANMF" && size >= 16) {
      frames++;
      const frameMs = data.readUIntLE(payload + 12, 3);
      ms += frameMs;
      if (frameMs < minFrameMs) minFrameMs = frameMs;
    }
    at += 8 + size + (size % 2);
  }
  return {
    width,
    height,
    seconds: ms / 1000,
    animated: frames > 1 || (hasAnimFlag && ms > 0),
    hasAlpha,
    minFrameMs: Number.isFinite(minFrameMs) ? minFrameMs : 0,
  };
}

function parseFrac(raw: string | undefined, sep: string) {
  if (!raw) return 0;
  const [a, b] = raw.split(sep).map(Number);
  return a! > 0 && (b === undefined || b > 0) ? a! / (b ?? 1) : 0;
}

export async function probe(input: string, mimetype: string, webp: WebpInfo | null): Promise<MediaProbe> {
  const parsed = await probeMedia(input);
  const streams = parsed.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const a = streams.find((s) => s.codec_type === "audio");
  const width = webp?.width || Number(v?.width) || 0;
  const height = webp?.height || Number(v?.height) || 0;
  const fps = parseFrac(v?.avg_frame_rate, "/") || parseFrac(v?.r_frame_rate, "/");
  const sar = parseFrac(v?.sample_aspect_ratio, ":") || 1;
  const nbFrames = Number(v?.nb_frames) || 0;
  const duration =
    webp?.seconds ||
    Number(a?.duration) ||
    Number(v?.duration) ||
    Number(parsed.format?.duration) ||
    0;
  const mime = mimetype.toLowerCase();
  const isGif = /^image\/gif/.test(mime) || v?.codec_name === "gif";
  const isApng = v?.codec_name === "apng";
  const format = parsed.format?.format_name ?? "";
  const isVideo = Boolean(v && !webp && !isGif && !isApng && (
    /^video\//.test(mime) || (duration > 0 && !/^(?:image2|.*_pipe)$/.test(format))
  ));
  const animated = webp
    ? webp.animated
    : isVideo || isGif || isApng
      ? nbFrames !== 1
      : nbFrames > 1;
  const hasAlpha = Boolean(
    webp?.hasAlpha || (v?.pix_fmt && /(?:rgba|bgra|argb|abgr|yuva|pal8|ya\d)/i.test(v.pix_fmt)),
  );
  return {
    width,
    height,
    fps,
    sar,
    animated,
    isVideo,
    hasAlpha,
    hasAudio: Boolean(a),
    audioCodec: a?.codec_name ?? "",
    duration,
  };
}

// Con x:x se recorta lo visible, como en cualquier imagen con transparencia: las bandas de un
// sticker o de un PNG no cuentan. Con reset=0, cropdetect da el área mayor de todos los cuadros
async function visible(input: string, seconds?: number) {
  const find = "format=rgba,alphaextract,cropdetect=skip=0:round=2:reset=0,metadata=print:file=-";
  const cap = seconds ? ["-t", String(seconds)] : [];
  const log = await ffmpeg(["-i", input, ...cap, "-vf", find, "-f", "null", "-"]);
  const box: Record<string, number> = {};
  for (const [, key, value] of log.matchAll(/cropdetect\.(\w)=(-?\d+)/g)) box[key!] = Number(value);
  return box.w! > 0 && box.h! > 0 ? [`crop=${box.w}:${box.h}:${box.x}:${box.y}`] : [];
}

type FrameGeometry = { crop: string[]; square: boolean; sar: boolean };

export function cropFilter([w, h]: Ratio, [fx, fy]: Focus = [0.5, 0.5]) {
  return `crop='min(iw,ih*${w}/${h})':'min(ih,iw*${h}/${w})':'max(0,min(iw-out_w,iw*${fx}-out_w/2))':'max(0,min(ih-out_h,ih*${fy}-out_h/2))'`;
}

export async function frameGeometry(
  input: string,
  info: MediaProbe,
  ratio?: Ratio,
  focus?: Focus,
  seconds?: number,
): Promise<FrameGeometry> {
  const [w, h] = ratio ?? [];
  const area = ratio && info.hasAlpha ? await visible(input, info.animated ? seconds : undefined) : [];
  const sar =
    Math.abs(info.sar - 1) > 0.01 ? [`scale=trunc(iw*${info.sar}/2)*2:ih`, "setsar=1"] : [];
  return {
    crop: ratio
      ? [
          ...area,
          ...sar,
          cropFilter(ratio, focus),
        ]
      : sar,
    square: ratio ? w === h : !sar.length && info.width > 0 && info.width === info.height,
    sar: sar.length > 0,
  };
}

export function fitFilters(
  geometry: FrameGeometry,
  info: Pick<MediaProbe, "width" | "hasAlpha">,
  ratio: Ratio | undefined,
  side: number,
  canvas = side,
) {
  const canvasScale = canvas !== side ? [`scale=${canvas}:${canvas}:flags=lanczos`] : [];
  const squareScale =
    !ratio && !geometry.sar && info.width === side
      ? []
      : [`scale=${side}:${side}:flags=lanczos`, ...(info.hasAlpha ? ["format=rgba"] : [])];
  return geometry.square
    ? [...squareScale, ...canvasScale]
    : [
        `scale=${side}:${side}:force_original_aspect_ratio=decrease:flags=lanczos`,
        "format=rgba",
        `pad=${side}:${side}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
        ...canvasScale,
      ];
}

// Passthrough cuando el WebP ya cumple el perfil; si hay que recodificar con libwebp, ajusta
// calidad, fps y lado de forma adaptativa para aprovechar el límite de bytes sin degradar
export async function toWebp(media: Media, profile: Profile, ratio?: Ratio, focus?: Focus): Promise<Media> {
  const native = webpInfo(media.data);
  const fixedCanvas = profile.fixedCanvas === true;
  const minFrameMs = profile.minFrameMs ?? 0;
  if (native && !ratio) {
    const limit = native.animated ? profile.bytes.animated : profile.bytes.still;
    const square =
      native.width > 0 &&
      native.width === native.height &&
      (fixedCanvas ? native.width === profile.size : native.width <= profile.size);
    const timing =
      !native.animated ||
      (native.seconds <= profile.seconds &&
        (!minFrameMs || (native.seconds > 0 && native.minFrameMs >= minFrameMs)));
    if (square && media.data.length <= limit && timing) {
      return { data: media.data, mimetype: "image/webp" };
    }
  }
  return withStickerEncodingSlot(() =>
    withTemp(async (dir) => {
      const input = join(dir, "input");
      const output = join(dir, "sticker.webp");
      await writeFile(input, media.data);
      const info = await probe(input, media.mimetype, native);
      const videoDetail = fixedCanvas && info.isVideo;
      const limit = info.animated ? profile.bytes.animated : profile.bytes.still;
      const geometry = await frameGeometry(input, info, ratio, focus, profile.seconds);
      const maxDim = Math.max(info.width, info.height) || profile.size;
      const startSide =
        !fixedCanvas && info.animated && !ratio ? Math.min(profile.size, maxDim) : profile.size;
      const sourceFps = info.fps > 0 ? info.fps : 0;
      const fpsCap =
        minFrameMs > 0
          ? Math.max(1, Math.min(profile.fps, Math.floor(1000 / minFrameMs)))
          : profile.fps;
      const startFps = info.animated
        ? sourceFps > 0 && sourceFps <= fpsCap
          ? Math.max(1, Math.round(sourceFps))
          : fpsCap
        : 0;
      const startQuality = info.animated ? 85 : 90;

      let side = startSide;
      let fps = startFps;
      let quality = startQuality;
      let best: Buffer | undefined;
      let polished = false;
      let forceFps = false;
      let lastLimit = limit;

      for (let attempt = 0; attempt < 6; attempt++) {
        // El lienzo fijo no se encoge: si el ajuste reduce el lado, se reescala al final
        const canvas = fixedCanvas ? profile.size : side;
        const keepTiming =
          info.animated &&
          !forceFps &&
          sourceFps > 0 &&
          fps >= sourceFps - 0.1 &&
          (!minFrameMs || native === null || native.minFrameMs >= minFrameMs);
        const timing = info.animated
          ? ["-t", String(profile.seconds), ...(keepTiming ? ["-fps_mode", "passthrough"] : [])]
          : [];
        const filters = [
          ...geometry.crop,
          ...(info.animated && !keepTiming ? [`fps=${fps}`] : []),
          ...fitFilters(geometry, info, ratio, side, canvas),
        ];
        const encode = [
          "-c:v",
          "libwebp",
          // Sin esto, libwebp redondea la pausa VFR al time base del encoder (p. ej. 100 ms)
          ...(info.animated && keepTiming && minFrameMs > 0 ? ["-enc_time_base:v", "1/1000"] : []),
          "-q:v",
          String(quality),
          "-compression_level",
          "3",
          ...(info.animated ? ["-loop", "0"] : []),
        ];
        const vf = filters.length ? ["-vf", filters.join(",")] : [];
        await ffmpeg(["-i", input, "-an", ...timing, ...vf, ...encode, output]);
        const size = (await stat(output)).size;
        let data: Buffer | undefined;
        let outputLimit = limit;
        let outputAnimated = info.animated;
        if (info.animated && (fixedCanvas || minFrameMs > 0)) {
          data = await readFile(output);
          const encoded = webpInfo(data);
          outputAnimated = Boolean(encoded?.animated);
          if (fixedCanvas && !outputAnimated) {
            outputLimit = profile.bytes.still;
          } else if (minFrameMs > 0 && outputAnimated && encoded!.minFrameMs < minFrameMs) {
            // Si ya se normalizó, repetir el mismo filtro no puede arreglarlo
            if (!keepTiming || forceFps) throw botError("sticker_size", "Animación fuera del contrato");
            forceFps = true;
            continue;
          }
        }
        lastLimit = outputLimit;
        if (size <= outputLimit) {
          data ??= await readFile(output);
          best = data;
          const lowered = quality < startQuality || side < startSide || fps < startFps;
          if (attempt < 5 && !polished && lowered && size < outputLimit * 0.78 && quality < 85) {
            polished = true;
            quality = Math.min(88, quality + (size < outputLimit * 0.65 ? 22 : 14));
            continue;
          }
          return { data: best, mimetype: "image/webp" };
        }
        if (best) return { data: best, mimetype: "image/webp" };

        const over = size / outputLimit;
        if (!outputAnimated) {
          if (quality > 45) {
            quality = Math.max(45, Math.round(quality - (over - 1) * 45 - 8));
          } else {
            side = Math.max(96, Math.min(side - 32, Math.floor((side * (1 / over) ** 0.55 * 0.94) / 16) * 16));
          }
          continue;
        }

        const fewerFrames = videoDetail && fps <= 6;
        const minQuality = fewerFrames ? 28 : 58;
        if (over <= (fewerFrames ? 1.4 : 1.28) && quality > minQuality) {
          quality = Math.max(minQuality, Math.round(quality - (over - 1) * 75 - 6));
          continue;
        }
        // En videos muy por encima del límite, conserva detalle reduciendo cuadros primero.
        const reduceFrames = videoDetail && over > 4 && fps > 10 && quality >= 80;
        const qFactor = reduceFrames ? 0.6 : quality >= 80 ? 0.82 : quality >= 68 ? 0.9 : 1;
        const previousQuality = quality;
        const previousFps = fps;
        quality = reduceFrames ? 40 : quality > 65 ? 65 : Math.max(fewerFrames ? minQuality : 40, quality - 10);
        let need = 1 / Math.max(1.01, over * qFactor);
        const preserveDetail = videoDetail && quality <= 40;
        if (fps > 10 && need < 0.85) {
          const minFps = reduceFrames ? 6 : 10;
          const fpsWeight = reduceFrames ? 0.55 : 0.35;
          const nextFps = Math.max(minFps, Math.min(fps - 2, Math.round(fps * need ** fpsWeight)));
          need /= (nextFps / fps) ** 0.9;
          fps = nextFps;
        } else if (preserveDetail ? fps > 6 : fps > 8 && side <= 224 && need < 0.88) {
          const nextFps = Math.max(preserveDetail ? 6 : 8, fps - 2);
          need /= (nextFps / fps) ** 0.9;
          fps = nextFps;
        }
        const sameEncoding = quality === previousQuality && fps === previousFps;
        if (need < 0.96 || sameEncoding) {
          const nextSide = Math.max(96, Math.min(side - 32, Math.floor((side * need ** 0.58 * 0.96) / 16) * 16));
          if (sameEncoding && nextSide === side) break;
          side = nextSide;
        }
      }
      throw botError("sticker_size", `No cabe en ${lastLimit / 1024} KB`);
    }),
  );
}
