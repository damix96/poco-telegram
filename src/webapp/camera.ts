export type PocoCameraSide = "back" | "front";

const CAMERA_NAMES: Record<PocoCameraSide, string> = {
  back: "/base/soc@0/cci@ac4a000/i2c-bus@0/camera@10",
  front: "/base/soc@0/cci@ac4a000/i2c-bus@0/camera@2d",
};

const BOUNDARY = "pocoframe";

let activeProc: ReturnType<typeof Bun.spawn> | null = null;

function stopActiveStream(): void {
  if (!activeProc) return;
  try {
    activeProc.kill("SIGTERM");
  } catch {
    // ignore
  }
  activeProc = null;
}

/**
 * Create an on-demand MJPEG HTTP streaming Response from POCO F1's libcamera via GStreamer.
 * Starts GStreamer only when requested and terminates it immediately when the client disconnects.
 */
export function createMjpegStreamResponse(
  side: PocoCameraSide,
  log: (msg: string) => void = () => {},
): Response {
  stopActiveStream();

  const camName = CAMERA_NAMES[side];
  const args = [
    "gst-launch-1.0",
    "-q",
    "libcamerasrc",
    `camera-name=${camName}`,
    "!",
    "video/x-raw,width=640,height=480",
    "!",
    "videorate",
    "!",
    "video/x-raw,framerate=15/1",
    "!",
    "queue",
    "leaky=downstream",
    "max-size-buffers=1",
    "!",
    "videoconvert",
    "!",
    "jpegenc",
    "quality=50",
    "!",
    "multipartmux",
    `boundary=${BOUNDARY}`,
    "!",
    "fdsink",
    "fd=1",
  ];

  log(`Starting on-demand ${side} MJPEG stream`);
  const proc = Bun.spawn(args, {
    stdout: "pipe",
    stderr: "pipe",
  });
  activeProc = proc;

  const reader = proc.stdout.getReader();

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          if (activeProc === proc) activeProc = null;
          return;
        }
        controller.enqueue(value);
      } catch {
        try {
          controller.close();
        } catch {
          // ignore
        }
        if (activeProc === proc) activeProc = null;
      }
    },
    cancel() {
      log(`Stopping ${side} MJPEG stream (viewer disconnected)`);
      try {
        reader.cancel().catch(() => {});
      } catch {
        // ignore
      }
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      if (activeProc === proc) activeProc = null;
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      Pragma: "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

export async function captureStillPhoto(side: PocoCameraSide): Promise<string> {
  stopActiveStream();
  const proc = Bun.spawn(["/usr/local/bin/poco-photo", side], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await proc.exited;
  const out = (await new Response(proc.stdout).text()).trim();
  if (code !== 0 || !out) {
    const err = (await new Response(proc.stderr).text()).trim();
    throw new Error(`poco-photo ${side} failed (${code}): ${err}`);
  }
  return out.split(/\r?\n/).pop()!.trim();
}
