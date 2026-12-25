import { botError } from "../errors.ts";
import { run } from "../exec.ts";
import { log } from "../log.ts";
import { SIZE } from "../media.ts";
import { USER_AGENT } from "./guard.ts";
import type { LinkItem, MediaKind } from "./index.ts";

export type Format = { url: string; protocol?: string; filesize?: number; vcodec?: string; acodec?: string; width?: number; height?: number; tbr?: number };
export type Info = { _type?: string; entries?: Info[]; formats?: Format[] };

// El motivo es la última línea con "ERROR:" de la salida de yt-dlp, sin ese prefijo
export function ytDlpReason(err: Error) {
  const reason = err.message.split(" / ").findLast((l) => l.includes("ERROR:")) ?? err.message;
  return reason.replace(/^.*ERROR:\s*/, "").slice(0, 200);
}

export const runYtDlp = (args: string[], timeout = 60_000) => {
  const python = process.env.YTDLP_PYTHON;
  const command = python || process.env.YT_DLP || "yt-dlp";
  return run(command, python ? ["-m", "yt_dlp", ...args] : args, timeout);
};

export async function ytDlp(link: string, options: string[] = []) {
  const flags = ["--dump-single-json", "--no-playlist", "--no-warnings", "--ignore-config"];
  const args = [...flags, "--socket-timeout", "15", "--user-agent", USER_AGENT, ...options, link];
  return JSON.parse(await runYtDlp(args)) as Info;
}

// Motivos de yt-dlp que mejoran al reintentar: tiempo de espera, 408/429/5xx y red
const TRANSIENT =
  /tardó más de|\btimed out\b|\btimeout\b|temporary failure in name resolution|connection (?:refused|reset|aborted|closed)|network is unreachable|no route to host|failed to establish|urlopen error|getaddrinfo|could not resolve|eof occurred|unexpected eof|rate.?limit|http (?:error )?(?:408|429|5\d\d)|too many requests/i;

// Motivos que no cambian al reintentar: pieza privada/eliminada, formato o sesión
const PERMANENT =
  /\b(?:video|tweet|post|content|media|account) (?:is )?(?:unavailable|not available|private)\b|\bprivate (?:video|post|content|account)\b|\bhas been removed\b|\bno longer (?:available|exists)\b|\bdoes not exist\b|\bnot available in your country\b|\brequires? (?:authentication|login)\b|\blog ?in required\b|\bsign in\b|\bmembers-only\b|\bnot a bot\b|\brequested format is not available\b|\bunsupported url\b|\b(?:live (?:event|stream)|is live|premiere?s?)\b|\b(?:post|status|tweet) not found\b|\bhttp (?:error )?(?:404|410)\b/i;

// 408/429/5xx se reintentan; el resto de 4xx finaliza.
export const isPermanentHttp = (status: number) =>
  status >= 400 && status < 500 && status !== 408 && status !== 429;

export const classifyYtDlp = (reason: string): "transient" | "permanent" | "unknown" =>
  TRANSIENT.test(reason) ? "transient" : PERMANENT.test(reason) ? "permanent" : "unknown";

// La primera fuente (embed, página web) falló de una forma que el reintento puede resolver.
// Las excepciones nativas del fetch/parse son reintentables; solo el guard habla con BotError.
export function transientLinkError(err: unknown) {
  const e = err as { name?: string; code?: unknown; message?: string };
  if (e?.name !== "BotError") return true;
  if (e?.code !== "link_http") return false;
  return !isPermanentHttp(Number(e.message?.match(/HTTP (\d+)/)?.[1] ?? 0));
}

const side = (f: Format) => Math.max(f.width ?? 0, f.height ?? 0);
const rate = (f: Format) => f.tbr ?? side(f);
const byShortSide = (direction: 1 | -1) => (a: Format, b: Format) =>
  direction * (Math.min(a.width!, a.height!) - Math.min(b.width!, b.height!)) || rate(a) - rate(b);

function knownOf(formats: Format[]) {
  const sound = formats.filter((f) => f.acodec && f.acodec !== "none");
  const usable = sound.length ? sound : formats;
  return { usable, known: usable.filter((f) => f.width && f.height) };
}

// La variante más chica que llegue a 720 px del lado corto; si ninguna llega, la más grande
export function pickVideoFormat(formats: Format[]) {
  const { usable, known } = knownOf(formats);
  if (!known.length) return usable.reduce((a, b) => (rate(a) <= rate(b) ? a : b));
  const fits = known.filter((f) => Math.min(f.width!, f.height!) >= 720);
  return [...(fits.length ? fits : known)].sort(byShortSide(fits.length ? 1 : -1))[0]!;
}

// Para audio sin pista separada: el video más chico que traiga sonido
export function pickAudioFormat(formats: Format[]) {
  const { usable, known } = knownOf(formats);
  if (!known.length) return [...usable].sort((a, b) => rate(a) - rate(b))[0]!;
  return [...known].sort(byShortSide(1))[0]!;
}

// Por cada entrada: la variante barata de sticker por defecto, o la pedida para video/audio
export function pickVideos(info: Info, accepts: (url: string) => boolean, kind?: MediaKind): string[] {
  const posts = info._type === "playlist" ? (info.entries ?? []).filter(Boolean) : [info];
  return posts.flatMap((post) => {
    // Solo archivos directos: un manifiesto HLS/DASH no se puede bajar con guardedFetch
    const formats = (post.formats ?? []).filter((f) => (!f.protocol || f.protocol === "https") && accepts(f.url));
    if (kind === "audio") {
      const audio = formats.findLast((f) => f.vcodec === "none" && f.acodec && f.acodec !== "none");
      if (audio) return [audio.url];
    }
    const pool = formats.filter((f) => f.vcodec !== "none");
    if (!pool.length) return [];
    if (kind === "video") return [pickVideoFormat(pool).url];
    if (kind === "audio") return [pickAudioFormat(pool).url];
    const { usable } = knownOf(pool);
    const fits = usable.filter((f) => side(f) >= SIZE);
    const score = (f: Format) => (fits.length ? -rate(f) : side(f) * 1e5 + rate(f));
    return [(fits.length ? fits : usable).reduce((a, b) => (score(b) > score(a) ? b : a)).url];
  });
}

type Fallback = {
  primary: () => Promise<LinkItem[]>; warn: string; providerCode: string;
  errors: [RegExp, string][]; noMedia: string; accepts: (url: string) => boolean; hosts: string[];
};

type YtDlpErrorOptions = {
  providerCode: string; retryOnUnknown?: boolean; errors?: [RegExp, string][]; prefix?: string;
};

export function ytDlpError(err: unknown, opts: YtDlpErrorOptions) {
  const { providerCode, retryOnUnknown = false, errors = [], prefix = "yt-dlp" } = opts;
  const reason = ytDlpReason(err as Error);
  const failure = classifyYtDlp(reason);
  const code = failure === "transient" || (failure === "unknown" && retryOnUnknown) ? "link_retry" : providerCode;
  for (const [pattern, message] of errors) if (pattern.test(reason)) return botError(code, message);
  return botError(code, `${prefix}: ${reason}`, err);
}

export async function resolveWithFallback(link: string, kind: MediaKind | undefined, opts: Fallback): Promise<LinkItem[]> {
  const { primary, warn, providerCode, errors, noMedia, accepts, hosts } = opts;
  let firstTransient = false;
  const found = await primary().catch((err) => {
    firstTransient = transientLinkError(err);
    log.warn(warn, err);
  });
  if (found?.length) return found.slice(0, 10);
  const info = await ytDlp(link).catch((err) => {
    throw ytDlpError(err, { providerCode, retryOnUnknown: firstTransient, errors });
  });
  const urls = pickVideos(info, accepts, kind);
  if (!urls.length) throw botError(firstTransient ? "link_retry" : providerCode, noMedia);
  return urls.slice(0, 10).map((url) => ({ url, hosts }));
}
