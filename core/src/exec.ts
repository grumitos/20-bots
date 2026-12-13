import { execFile } from "child_process";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { log } from "./log.ts";

export function run(command: string, args: string[], timeout = 120_000) {
  return new Promise<string>((resolve, reject) => {
    const options = { timeout, maxBuffer: 50 * 1024 * 1024, windowsHide: true };
    execFile(command, args, options, (err, stdout, stderr) => {
      const tail = String(stderr).trim().split(/\r?\n/).slice(-3).join(" / ");
      const why = err?.killed ? `tardó más de ${timeout / 1000} s` : tail || err?.message;
      if (err) reject(Object.assign(err, { message: `${command} falló: ${why}` }));
      else resolve(stdout);
    });
  });
}

export const ffmpeg = (args: string[], timeout = 120_000) =>
  run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args], timeout);

export async function withTemp<T>(task: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "bots-"));
  try {
    return await task(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch((err) => log.warn("No se pudo limpiar el temporal", err));
  }
}

export function createKeyedQueue() {
  const queues = new Map<string, Promise<unknown>>();
  return function enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const next = (queues.get(key) ?? Promise.resolve()).then(task);
    const tail = next.catch(() => undefined);
    queues.set(key, tail);
    void tail.then(() => queues.get(key) === tail && queues.delete(key));
    return next;
  };
}
