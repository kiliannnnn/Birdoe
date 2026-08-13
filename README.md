# birdoe

A bird box built from an ESP32-CAM: the board captures frames and POSTs them to
a small Node server, which decides whether anything actually moved, crops what
did, and runs a local ONNX classifier over the crop to name the species. Nothing
leaves your network.

```
ESP32-CAM  ──HTTP POST /capture──▶  birdoe-api  ──▶  motion gate
                                                 └─▶  crop what moved
                                                 └─▶  ONNX classifier
                                                 └─▶  captures/ + detections.jsonl
                                                 └─▶  gallery at http://<host>:3000
```

- `birdoe-ino/` — Arduino sketch for the ESP32-CAM
- `birdoe-api/` — ingest, motion detection, classification, gallery

---

## ⚠️ Rotate your Wi-Fi password

Commit `9715d69` put a real SSID and password into this **public** repository.
The credentials are now in `birdoe-ino/secrets.h`, which is gitignored — but
removing them from the working tree does not remove them from git history, and
anyone can read that history.

**Change your Wi-Fi password on the router.** That is the only fix that works.
Rewriting history (`git filter-repo`, or deleting and recreating the repo) is
worth doing afterwards, but assume the old password is public.

---

## Quick start

### 1. Server

```bash
cd birdoe-api
npm install
npm run fetch-model     # downloads models/model.onnx + labels.txt (~14 MB)
npm run dev             # http://localhost:3000
```

Open <http://localhost:3000> for the gallery. `npm run dev` works without the
model too — captures are stored, just without species labels, and `/health`
tells you why.

> If `npm install` fails inside `onnxruntime-node` with `ECONNRESET`, run
> `npm install --ignore-scripts`. The inference binaries ship in the npm package
> itself; the postinstall step only fetches optional CUDA libraries, and CPU
> inference works fine without them.

Find the LAN IP the ESP32 should post to:

```bash
hostname -I | awk '{print $1}'      # Linux
ipconfig getifaddr en0              # macOS
```

### 2. Firmware

```bash
cd birdoe-ino
cp secrets.example.h secrets.h      # then edit it
```

In the Arduino IDE: install the **esp32** boards package (Boards Manager →
"esp32" by Espressif, **2.0.4 or newer**), pick **AI Thinker ESP32-CAM**, set
Partition Scheme to **Huge APP (3MB No OTA)**, and flash. `camera_index.h` is
not needed — this is not the CameraWebServer example.

To flash an AI-Thinker board you must bridge **GPIO 0 to GND**, press reset,
upload, then remove the jumper and reset again.

Watch the serial monitor at 115200 baud. A healthy boot looks like:

```
[boot] birdoe 2.0.0  device=birdoe-01
[cam] psram=yes
[cam] ready  sensor=0x26  frame=8  fb_count=2
[wifi] connected  ip=192.168.1.57  rssi=-58 dBm
[cam] frame 800x600  52140 bytes  heap=141232  rssi=-58
[http] 201 {"id":"a1b2c3d4","motion":{...},"bird":true,"species":"Robin",...}
```

---

## Troubleshooting

These are the four failure modes this build is designed around.

### The board reboots at random, or resets the moment it transmits

Nearly always power, not software. The camera plus the Wi-Fi radio pulls current
spikes well past what a laptop USB port or a USB-TTL adapter's 3.3 V regulator
can deliver.

- Feed **5 V into the 5V pin** from a supply rated **2 A or more**. Do not power
  a camera board from the 3.3 V pin.
- Use short, thick power leads. Long dupont wires drop enough voltage on their
  own to cause this.
- Solder a **470 µF (or larger) electrolytic capacitor across 5V and GND**,
  close to the board. This alone fixes most cases.
- The firmware already disables the on-chip brownout detector
  (`DISABLE_BROWNOUT_DETECTOR`) and drops Wi-Fi TX power to 15 dBm
  (`WIFI_TX_POWER`), which is the second most common cause — 19.5 dBm makes the
  current spikes noticeably worse for no useful range gain in a garden.
- Leave `FLASH_LED_ENABLED` at 0. The on-board LED draws ~200 mA.

If the serial log shows `[boot] reset reason=` with a value other than 1
(power-on), the board is resetting rather than being power-cycled — check
`esp_reset_reason` values in the ESP-IDF docs.

### `Camera init failed: 0x105` / `0x20004`, or it fails every other boot

- The old sketch declared `camera_config_t config;` without initialising it, so
  fields it never set — `sccb_i2c_port` in particular — held stack garbage.
  That produces exactly these errors, intermittently. Fixed by zero-initialising
  the struct.
- The firmware now retries automatically: full settings → 10 MHz XCLK → QVGA.
  If the log shows it succeeding on a fallback rung, your sensor module does not
  like 20 MHz; set `XCLK_FREQ_HZ` to `10000000` in `config.h` to skip the dance.
- Still failing on every rung: reseat the ribbon cable. It is the single most
  common hardware fault on these boards, and a partly seated cable produces the
  same error codes as a dead sensor.

### Green, striped or garbage images

- The first frames out of an OV2640 are junk while the PLL locks and
  auto-exposure converges. The firmware grabs and discards `WARMUP_FRAMES` (4)
  after init.
- With PSRAM the driver runs two frame buffers, and a naive `esp_camera_fb_get()`
  hands back the *previous* frame — at a 30 s interval that means every image is
  30 s stale. `captureFresh()` drops the queued buffers first.
- Every frame is checked for JPEG SOI/EOI markers on the device *and* on the
  server, so a truncated DMA transfer is dropped instead of being stored as a
  corrupt file (the server answers `422`).
- Dark or purple corners are lens shading; `set_lenc(s, 1)` is now on.
- Upside-down mounting: set `CAMERA_VFLIP` / `CAMERA_HMIRROR` in `config.h`.

### Uploads fail, or the box falls off the network

- `[http] failed: connection refused` — `SERVER_URL` in `secrets.h` points at
  the wrong address. It must be the server machine's LAN IP, not `localhost`,
  and the server must be listening on `0.0.0.0` (the default).
- `[http] failed: read Timeout` — check the firewall on the server machine.
  On Linux: `sudo ufw allow 3000/tcp`.
- The firmware retries three times with exponential backoff, and skips retrying
  on a 4xx since re-sending identical bytes cannot help.
- Reconnects are handled without rebooting. The board only restarts after
  `WIFI_MAX_RECONNECT_FAILURES` consecutive failures, so a router reboot no
  longer puts the box into a restart loop.
- Weak signal (`rssi` worse than about −75 dBm) causes stalled POSTs more than
  outright disconnects. Move the box, or raise `WIFI_TX_POWER` back up — but see
  the brownout section first.
- `413` from the server: the frame is bigger than `BIRDOE_MAX_UPLOAD_BYTES`.
  Lower `FRAME_SIZE_PSRAM` or raise `JPEG_QUALITY_PSRAM`.

---

## How the pipeline works

**Motion gate.** Each frame is reduced to a 64×48 greyscale fingerprint and
compared against the previous one from the *same device*. The median difference
is subtracted before thresholding, so a cloud crossing the sun — which shifts
every pixel by a similar amount — does not read as motion. What survives is a
changed-pixel ratio and a bounding box.

Without this, a 30 s capture interval means ~2880 near-identical frames a day,
each one a pointless classifier run and a pointless file on disk.

**Crop.** The bounding box is padded, squared up and clamped to the frame. A
sparrow is a few hundred pixels in an 800×600 image; handing the classifier the
whole scene gets you a confident `"fence"`.

**Classify.** The crop is normalised per the model manifest and run through
ONNX Runtime. With the default ImageNet model, the "bird score" is the summed
probability across the 59 ImageNet classes that are birds, and the species is
the strongest of those.

**Store.** The JPEG and a 320 px thumbnail go under
`captures/<date>/<device>/`, and one JSON line per frame goes into
`captures/detections.jsonl`. `BIRDOE_SAVE_MODE` decides which frames are kept
at all.

## Testing without hardware

`npm run replay` POSTs a folder of JPEGs at a running server and prints what it
made of each one. Use it to check the server and classifier before any hardware
is involved, and to tune the motion threshold against frames the box actually
produced.

```bash
npm run replay -- ./photos                       # some bird photos
npm run replay -- ./captures/2026-08-13/birdoe-01 # replay a real day, in order
npm run replay -- ./photos --force                # score every frame, skip the gate
```

```
frame                                    motion   bird  species
--------------------------------------------------------------------------------
09-41-07.jpg                             0.00%     no  not classified
09-41-37.jpg                             2.14%*   yes  Goldfinch (81%)
09-42-07.jpg                             0.31%     no  not classified
```

A `*` means the motion gate fired. Frames without one were never shown to the
classifier — which is the point, but it is also the first thing to check when
birds are being missed.

`--force` sets the `x-force` header, which bypasses the gate and keeps the frame
regardless of `BIRDOE_SAVE_MODE`. It works against a live box too, when you want
to ask it what it can see right now.

### Tuning the motion gate

Watch the `motion=` value in the server log while something is actually at the
feeder, then set `BIRDOE_MOTION_THRESHOLD` a little below it.

| Symptom | Change |
| --- | --- |
| Branches and shadows trigger constantly | raise `BIRDOE_MOTION_THRESHOLD` |
| Small or distant birds are missed | lower `BIRDOE_MOTION_THRESHOLD` |
| Grainy night frames trigger | raise `BIRDOE_MOTION_PIXEL_DELTA` |

---

## Swapping in a different classifier

`models/manifest.json` describes everything the `.onnx` file does not: input
size, tensor layout, normalisation, and which output classes are birds. Point it
at a different model and no code changes:

```json
{
  "name": "my-bird-model",
  "inputSize": 260,
  "layout": "NCHW",
  "scale": "0-1",
  "mean": [0.485, 0.456, 0.406],
  "std": [0.229, 0.224, 0.225],
  "softmax": "auto",
  "labelsFile": "labels.txt"
}
```

Input and output tensor names are read from the model itself, so a re-export
does not need the manifest touched. `"softmax": "auto"` detects whether the
model already ends in a softmax.

Omit `birdClassesFile` when the model is bird-only — every class then counts as
a bird and the score is just the top-1 confidence. A dedicated bird model (the
525-species EfficientNet exports on Hugging Face, say) will do far better on
European garden birds than the ImageNet default, which only knows about 59 bird
classes; the default is there because it downloads in one command and needs no
conversion step.

---

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/capture` | Ingest a JPEG. Returns the classification result. |
| `GET` | `/api/detections` | List detections, newest first. |
| `GET` | `/api/stats` | Totals per device and per species. |
| `GET` | `/captures/<path>` | Serve a stored frame or thumbnail. |
| `GET` | `/health` | Liveness, plus why the classifier is or is not loaded. |
| `GET` | `/` | Gallery. |

`/api/detections` accepts `device`, `species`, `birds=1`, `since`, `until`
(ISO 8601), `limit` (max 1000) and `offset`.

Request headers on `/capture`: `x-device`, `x-device-token`, `x-force`,
`x-rssi`, `x-free-heap`, `x-battery-mv`, `x-uptime-ms`, `x-firmware`.

Configuration is documented in [`birdoe-api/.env.example`](birdoe-api/.env.example).

---

## Optional hardware

**PIR motion sensor.** Set `PIR_ENABLED 1` and wire an HC-SR501 or AM312 to
GPIO 13. The box then captures on motion rather than on a timer, with a cooldown
and a periodic keep-alive frame.

**Battery.** Set `BATTERY_ADC_PIN` to an unused ADC1 pin behind a 2:1 divider;
the voltage is sent as `x-battery-mv` and shown in the detection record. Set
`DEEP_SLEEP_ENABLED 1` to sleep between captures — each wake is a fresh boot, so
budget ~2 s of Wi-Fi join time per capture.

---

## Development

```bash
cd birdoe-api
npm test          # 94 tests, no model or hardware needed
npm run typecheck # src, tests and scripts
npm run build     # -> dist/
npm start
```

The ONNX runtime is an optional dependency and is imported lazily, so the test
suite and the build both run on machines where it cannot be installed.

The ONNX code path is covered against real onnxruntime rather than a mock:
`test/helpers/onnx-model.ts` hand-encodes a tiny ONNX graph whose weights route
each colour channel to a known class, so a solid red frame must come back as a
specific species. That catches a wrong tensor layout, colour order, scale or
input size — mistakes which otherwise produce confident nonsense instead of an
error. Those tests skip themselves when onnxruntime-node is not installed.
