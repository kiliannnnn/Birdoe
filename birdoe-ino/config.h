// Tunables for the birdoe firmware. Safe to commit — no credentials here.
#pragma once

// ---------------------------------------------------------------------------
// Board
// ---------------------------------------------------------------------------
// Pin map is pulled from camera_pins.h. Change this line if you are not on an
// AI-Thinker ESP32-CAM (see camera_pins.h for the list of supported models).
#define CAMERA_MODEL_AI_THINKER

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------
// How often to capture when no PIR sensor is wired up.
#define CAPTURE_INTERVAL_MS 30000UL

// Frame size used when PSRAM is available. Bigger frames give the classifier a
// lot more to work with; SVGA (800x600) is a good balance at ~40-80 KB/frame.
// Options: FRAMESIZE_VGA, FRAMESIZE_SVGA, FRAMESIZE_XGA, FRAMESIZE_UXGA.
#define FRAME_SIZE_PSRAM FRAMESIZE_SVGA

// Frame size used without PSRAM. Do not raise this: without PSRAM the frame
// buffer lives in DRAM and anything above QVGA fails to allocate.
#define FRAME_SIZE_NO_PSRAM FRAMESIZE_QVGA

// 10 (best) .. 63 (worst). Below 10 regularly overflows the buffer on OV2640.
#define JPEG_QUALITY_PSRAM 12
#define JPEG_QUALITY_NO_PSRAM 15

// The sensor needs a few frames before auto-exposure and auto-white-balance
// settle. The first frames after boot are the classic green/striped garbage
// images, so we grab and throw them away.
#define WARMUP_FRAMES 4
#define WARMUP_FRAME_DELAY_MS 120

// Flip the image if the camera is mounted upside down.
#define CAMERA_VFLIP 0
#define CAMERA_HMIRROR 0

// XCLK frequency. 20 MHz is the stock value; some OV2640 clones only enumerate
// reliably at 10 MHz. On camera init failure we automatically retry at
// XCLK_FREQ_FALLBACK_HZ before giving up.
#define XCLK_FREQ_HZ 20000000
#define XCLK_FREQ_FALLBACK_HZ 10000000

// ---------------------------------------------------------------------------
// Motion trigger (optional)
// ---------------------------------------------------------------------------
// Set to 1 and wire an HC-SR501/AM312 PIR to PIR_PIN to capture on motion
// instead of on a fixed interval. GPIO 13 is free on the AI-Thinker board and
// is RTC-capable, so it can also wake the board from deep sleep.
#define PIR_ENABLED 0
#define PIR_PIN 13
// Ignore further triggers for this long after a capture.
#define PIR_COOLDOWN_MS 8000UL
// Even with a PIR, still send a keep-alive frame this often (0 disables).
#define PIR_HEARTBEAT_MS 900000UL

// ---------------------------------------------------------------------------
// Power
// ---------------------------------------------------------------------------
// Deep sleep between captures. Saves a lot of power on battery, but the board
// reboots every cycle, so add ~2 s of wake + Wi-Fi time to each capture.
#define DEEP_SLEEP_ENABLED 0

// Wi-Fi transmit power. The 19.5 dBm maximum draws current peaks that brown out
// marginal power supplies on the ESP32-CAM — this is the single most common
// cause of random reboots. 15 dBm is plenty for a garden.
#define WIFI_TX_POWER WIFI_POWER_15dBm

// The board's own brownout detector fires on the current spike at the start of
// a Wi-Fi transmit and resets the board even when the supply recovers fine.
// Disabling it is the standard ESP32-CAM workaround. Keep your supply healthy:
// 5 V / 2 A into the 5V pin, short thick wires, and a 470 uF cap across 5V/GND.
#define DISABLE_BROWNOUT_DETECTOR 1

// Set to 1 to fire the on-board flash LED (GPIO 4) while capturing. It draws
// ~200 mA and is a reliable way to brown out the board. Leave it off outdoors.
#define FLASH_LED_ENABLED 0
#define FLASH_LED_DUTY 40  // 0-255, only used when FLASH_LED_ENABLED

// Optional battery monitoring: wire the battery through a 2:1 divider into an
// ADC1 pin (GPIO 32-39, but not the ones the camera uses). Set to -1 to skip.
#define BATTERY_ADC_PIN -1
#define BATTERY_DIVIDER_RATIO 2.0f

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------
#define HTTP_TIMEOUT_MS 15000
#define HTTP_MAX_ATTEMPTS 3
#define HTTP_RETRY_BASE_MS 1500UL

// How long a single join attempt may take before it is given up on.
#define WIFI_CONNECT_TIMEOUT_MS 30000UL

// Reboot only after being off the network this long. Rebooting cannot fix a
// router that is down, so this wants to be generous — it is here to recover
// from a wedged Wi-Fi stack, not to react to an outage.
#define WIFI_REBOOT_AFTER_MS 600000UL

#define FIRMWARE_VERSION "2.0.0"
