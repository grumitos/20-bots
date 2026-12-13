import { run } from "./exec.ts";

export type Media = { data: Buffer; mimetype: string };

export type MediaStream = {
  index: number;
  codec_type: string;
  codec_name: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  bit_rate?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  sample_aspect_ratio?: string;
  nb_frames?: string;
  duration?: string;
  disposition?: { attached_pic?: number };
};

export async function probeMedia(path: string, inputArgs: string[] = []) {
  const args = [
    "-v", "error",
    "-show_entries", "stream=index,codec_type,codec_name,width,height,pix_fmt,bit_rate,avg_frame_rate,r_frame_rate,sample_aspect_ratio,nb_frames,duration:stream_disposition=attached_pic:format=duration,format_name:format_tags=major_brand",
    "-of", "json", ...inputArgs, path,
  ];
  return JSON.parse(await run("ffprobe", args, 30_000)) as {
    streams?: MediaStream[];
    format?: { duration?: string; format_name?: string; tags?: { major_brand?: string } };
  };
}

// Lado mínimo con el que links elige entre las variantes de video
export const SIZE = 512;
