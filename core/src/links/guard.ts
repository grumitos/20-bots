import { botError } from "../errors.ts";

export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/146.0.0.0 Safari/537.36";
export const LINK_MEDIA_BYTES = 50 * 1024 * 1024;

type Options = { maxBytes?: number; timeout?: number; headers?: Record<string, string>; method?: string; body?: string };

type Guarded = Options & { stop?: (url: URL) => boolean };

type ReadLimit = { maxBytes: number; tooBig: () => Error; empty: () => Error };

export const allowed = ({ protocol, port, hostname }: URL, hosts: string[]) =>
  protocol === "https:" && !port && hosts.some((h) => hostname === h || hostname.endsWith(`.${h}`));

// Lee el cuerpo sin pasarse del tope, también si el servidor no manda Content-Length
export async function readBody(res: Response, { maxBytes, tooBig, empty }: ReadLimit) {
  if (Number(res.headers.get("content-length")) > maxBytes) {
    await res.body?.cancel();
    throw tooBig();
  }
  if (!res.body) throw empty();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > maxBytes) throw tooBig();
    chunks.push(chunk);
  }
  if (!size) throw empty();
  return { data: Buffer.concat(chunks), type: res.headers.get("content-type") ?? "" };
}

async function openGuarded(link: string | URL, hosts: string[], options: Guarded = {}) {
  const { timeout = 60_000, stop } = options;
  const headers = { "User-Agent": USER_AGENT, ...options.headers };
  let url = new URL(link);
  for (let hops = 0; ; hops++) {
    if (!allowed(url, hosts)) throw botError("link_host", `Dominio no permitido: ${url.origin}`);
    if (stop?.(url)) return { url, res: null };
    const signal = AbortSignal.timeout(timeout);
    const res = await fetch(url, { headers, redirect: "manual", signal, method: options.method, body: options.body });
    const location = res.status >= 300 && res.status < 400 && res.headers.get("location");
    if (location) {
      await res.body?.cancel();
      if (hops >= 5) throw botError("link_redirects", "Demasiadas redirecciones");
      url = new URL(location, url);
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw botError("link_http", `${url.hostname} respondió HTTP ${res.status}`);
    }
    return { url, res };
  }
}

export async function guardedFetch(link: string | URL, hosts: string[], options: Guarded = {}) {
  const { maxBytes = 10 * 1024 * 1024 } = options;
  const { url, res } = await openGuarded(link, hosts, options);
  if (!res) return { url, data: Buffer.alloc(0), type: "", headers: new Headers() };
  const tooBig = () => botError("link_size", `El archivo supera ${maxBytes / 1048576} MB`);
  const empty = () => botError("link_empty", `${url.hostname} no devolvió cuerpo`);
  const { data, type } = await readBody(res, { maxBytes, tooBig, empty });
  return { url, data, type, headers: res.headers };
}

export async function fetchJson<T>(url: string, hosts: string[], headers?: Record<string, string>, opts?: Omit<Options, "headers">) {
  const { data } = await guardedFetch(url, hosts, { timeout: 8000, ...opts, headers });
  return JSON.parse(data.toString("utf8")) as T;
}

export async function probeRemoteMedia(link: string | URL, hosts: string[], headers?: Record<string, string>) {
  const { url, res } = await openGuarded(link, hosts, {
    timeout: 15_000,
    headers: { ...headers, Range: "bytes=0-0" },
  });
  await res!.body?.cancel();
  const contentRange = res!.headers.get("content-range");
  const total = contentRange ? Number(contentRange.split("/")[1]) : Number(res!.headers.get("content-length"));
  return {
    url: url.href,
    type: (res!.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase(),
    acceptRanges: res!.status === 206 || res!.headers.get("accept-ranges") === "bytes",
    size: Number.isFinite(total) && total > 0 ? total : null,
  };
}
