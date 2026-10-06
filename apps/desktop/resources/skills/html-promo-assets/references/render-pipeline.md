# Render pipeline — exact calls, browser paths, ffmpeg, verification

`scripts/render.mjs` implements everything below; read this when you need to debug it, port it, or
render something it does not cover (a different size per page, a custom wait condition).

## What the renderer does, in order

| # | CDP call | Why |
|---|---|---|
| 1 | `Target.createTarget {url:'about:blank'}` + `Target.attachToTarget {flatten:true}` | one page target; `flatten` keeps page commands and events on the browser socket with a `sessionId` |
| 2 | `Page.enable` | receives `Page.loadEventFired` / lifecycle events |
| 3 | `Emulation.setDeviceMetricsOverride {width,height,deviceScaleFactor:1,mobile:false}` | **this is what makes the output the size you asked for** — `--window-size` alone gives you a shorter viewport (1920×1080 → 1920×993) and clips the footer |
| 4 | `Page.navigate {url: file://…}` then poll `document.readyState === 'complete'` | the render must be offline and deterministic; polling beats relying on an event that may fire before the socket is attached |
| 5 | static: `Page.captureScreenshot {format:'png',fromSurface:true,captureBeyondViewport:false}` | one shot = the poster |
| 5' | video: per frame `Runtime.evaluate window.seek(t)` → settle → `Page.captureScreenshot {format:'jpeg',quality:88}` | the HTML is the animation; the renderer is the clock |
| 6 | `Browser.close`, kill the child, delete the throwaway profile | a left-over browser holds the port and the next render silently talks to it |

Launch flags used: `--headless=new --no-sandbox --disable-gpu --hide-scrollbars
--force-device-scale-factor=1 --remote-allow-origins=* --remote-debugging-port=<free>
--user-data-dir=<unique tmp dir>`.

- `--remote-allow-origins=*` is what stops `WebSocket 403 / Rejected an incoming WebSocket connection`.
- The profile dir must be unique per run: reusing it makes the second launch exit while the first
  process keeps serving your commands (you then render the OLD page and wonder why edits do nothing).
- The port is picked by binding `127.0.0.1:0` and reading it back — never hardcode 9333 and never run
  two renders at once in one session.

## Browser discovery (`--browser <path>` overrides)

| OS | Candidates, in order |
|---|---|
| macOS | `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`, `Chromium`, `Microsoft Edge`, `Brave Browser`, `/opt/homebrew/bin/chromium`, `/usr/local/bin/chromium` |
| Windows | `%ProgramFiles%\Google\Chrome\Application\chrome.exe`, `%ProgramFiles(x86)%` same, `%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe`, `%LOCALAPPDATA%\Chromium\Application\chrome.exe` |
| Linux | `/usr/bin/google-chrome`, `google-chrome-stable`, `chromium`, `chromium-browser`, `microsoft-edge`, `/snap/bin/chromium` |

Nothing found ⇒ report it. Do **not** hand-write a PNG, do not fabricate an MP4, and do not silently
deliver the HTML alone as if it were the asset — the user asked for an image/video.

## Sizes

| Asset | Canvas | Render args |
|---|---|---|
| Slide-shaped poster / feature banner | 1920×1080 | `--width 1920 --height 1080` |
| Square cover (store / workshop / social avatar) | 1080×1080 | `--width 1080 --height 1080` |
| Feed / story | 1080×1920 | `--width 1080 --height 1920` |
| Wide header | 1600×900 | `--width 1600 --height 900` |

The CSS box and the args must agree; a mismatch shows as padding in the PNG, not an error.

## Video

- `window.seek(t)` must be a **pure function of t** and must run without awaiting: `rAF`, CSS
  animations, `<video>` playback state and `setTimeout` chains are all invisible to a stepper.
- Frames: `--frames 90 --fps 30` = 3.0 s. 3 s is the usual length for a launch clip; 6 s (180 frames)
  is the ceiling before a hook feels long.
- Encode: `ffmpeg -y -framerate <fps> -i frames/f%03d.jpg -c:v libx264 -pix_fmt yuv420p -crf 19
  -movflags +faststart out.mp4`. `-pix_fmt yuv420p` is mandatory for players/Steam; `+faststart` moves
  the moov atom for web/streaming.
- Encoding a 1920×1080 3 s clip takes seconds; the frame render dominates (~90 CDP round-trips). Run
  both as background processes and poll when the clip is longer than a few seconds.
- Delete `frames/` after encoding (600 JPEG ≈ 64 MB). Keep the PNG/MP4 and the HTML.

## Verification recipes

```bash
# poster: exact size (also the parser inside render.mjs prints width/height)
python3 -c "import struct,sys;d=open('poster.png','rb').read(33);print(struct.unpack('>II',d[16:24]))"
# video: size, fps, frames, duration
ffprobe -v error -select_streams v -show_entries stream=width,height,nb_frames,r_frame_rate,duration -of csv=p=0 promo.mp4
# still frames to eyeball the animation (look at them — never trust the design)
ffmpeg -y -v error -ss 0.1 -i promo.mp4 -frames:v 1 f_start.png
ffmpeg -y -v error -ss 2.8 -i promo.mp4 -frames:v 1 f_end.png
```

Then read the still(s) with vision and check: nothing clipped at the canvas edge, every string you
meant to show is present, no placeholder copy, no element collisions, and (for video) the start and end
frames are actually different — an animation whose `seek()` never changes anything renders 90
identical frames and ffmpeg happily encodes a frozen clip.

## Known-good baseline (measured)

On Linux x64 with `google-chrome` + `ffmpeg 7.1`: poster 1920×1080 in ~1.5 s (411 KB PNG);
90 frames at 1920×1080 in ~9.5 s; encode to a 3.0 s 110 KB MP4. Use this to judge "is it hung?".
