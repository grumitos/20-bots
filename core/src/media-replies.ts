import { join } from "path";
import { check, entriesOf, isObj } from "./config.ts";
import { createKeyedQueue } from "./exec.ts";
import { readJson, writeJson } from "./store.ts";

type Pool = { audio: string; video: string; firstVideo: boolean; audioAsVoice: boolean };
type Kind = "audio" | "video";
const audioFile = /^[^/\\:\0]+\.ogg$/i;
const videoFile = /^[^/\\:\0]+\.mp4$/i;

export function mediaReplies(source: unknown) {
  const pools = new Map<string, Pool>();
  for (const [name, value] of entriesOf(source)) {
    const pool = isObj(value) ? value : {};
    const { audio, video, firstVideo, audioAsVoice } = pool;
    if (
      /^[a-z0-9]{1,32}$/.test(name) &&
      typeof audio === "string" && audioFile.test(audio) &&
      typeof video === "string" && videoFile.test(video) &&
      (firstVideo === undefined || typeof firstVideo === "boolean") &&
      (audioAsVoice === undefined || typeof audioAsVoice === "boolean")
    ) pools.set(name, { audio, video, firstVideo: firstVideo === true, audioAsVoice: audioAsVoice === true });
    else check(value, false, "mediaReplies." + name, "requiere un Ogg, un MP4 y permite firstVideo y audioAsVoice como booleanos");
  }
  return pools;
}

export async function readPoolAsset(root: string, kind: Kind, name: string, maxBytes: number) {
  const mimetype = kind === "audio" ? "audio/ogg; codecs=opus" : "video/mp4";
  const file = Bun.file(join(root, "assets", kind === "audio" ? "audios" : "videos", name));
  if (!file.size || file.size > maxBytes) throw new Error("Medio de respuesta vacío o fuera del límite");
  return { data: Buffer.from(await file.arrayBuffer()), mimetype };
}

export function createMediaReplyPool(dataDir: string) {
  const file = join(dataDir, "media-replies.json");
  const sent = new Map(entriesOf(readJson<unknown>(file, {})));
  const enqueue = createKeyedQueue();

  return (name: string, pool: Pool, deliver: (kind: Kind, file: string) => Promise<boolean>) =>
    enqueue(name, async () => {
      const first = pool.firstVideo && sent.get(name) !== pool.video;
      const kind = first || Math.random() < 0.5 ? "video" : "audio";
      const delivered = await deliver(kind, pool[kind]);
      if (first && delivered) {
        sent.set(name, pool.video);
        writeJson(file, Object.fromEntries(sent));
      }
      return delivered;
    });
}
