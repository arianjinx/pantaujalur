import { type Keyframe, KeyframeUnavailable } from "./keyframe";

const MAX_WIDTH = 640;
const JPEG_QUALITY = 0.75;

export class CodecUnsupported extends KeyframeUnavailable {}

export const canDecodeKeyframes = () => typeof VideoDecoder === "function";

export async function decodeKeyframe({
  codec,
  data,
}: Keyframe): Promise<VideoFrame> {
  const config = { codec, optimizeForLatency: true };
  const { supported } = await VideoDecoder.isConfigSupported(config);
  if (!supported) throw new CodecUnsupported(`Cannot decode ${codec}`);
  const frames: VideoFrame[] = [];
  let failure: unknown = null;
  const decoder = new VideoDecoder({
    output: (frame) => frames.push(frame),
    error: (error) => {
      failure = error;
    },
  });
  try {
    decoder.configure(config);
    decoder.decode(new EncodedVideoChunk({ type: "key", timestamp: 0, data }));
    await decoder.flush();
  } catch (error) {
    failure ??= error;
  } finally {
    if (decoder.state !== "closed") decoder.close();
  }
  const [frame, ...extra] = frames;
  for (const other of extra) other.close();
  if (failure !== null || !frame) {
    frame?.close();
    throw new KeyframeUnavailable(String(failure ?? "No frame decoded"));
  }
  return frame;
}

export async function encodeJpeg(
  source: CanvasImageSource,
  width: number,
  height: number,
): Promise<Blob> {
  const scale = Math.min(1, MAX_WIDTH / width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas.getContext("2d")?.drawImage(source, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY),
  );
  if (!blob) throw new Error("The frame could not be encoded");
  return blob;
}

export async function keyframeJpeg(keyframe: Keyframe): Promise<Blob> {
  const frame = await decodeKeyframe(keyframe);
  try {
    return await encodeJpeg(frame, frame.displayWidth, frame.displayHeight);
  } finally {
    frame.close();
  }
}
