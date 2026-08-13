// birdoe — ESP32-CAM bird box
//
// Captures a frame (on a timer or on PIR motion) and POSTs the JPEG to the
// birdoe-api server, which does the motion gating and species classification.
//
// Setup: copy secrets.example.h to secrets.h and fill it in, then review
// config.h. Board: "AI Thinker ESP32-CAM", partition scheme "Huge APP".

#include "config.h"

#if __has_include("secrets.h")
#include "secrets.h"
#else
#error "Missing secrets.h — copy secrets.example.h to secrets.h and fill in your Wi-Fi credentials."
#endif

#include "camera_pins.h"
#include "esp_camera.h"
#include <HTTPClient.h>
#include <WiFi.h>

#if DISABLE_BROWNOUT_DETECTOR
#include "soc/rtc_cntl_reg.h"
#include "soc/soc.h"
#endif

#if DEEP_SLEEP_ENABLED
#include "esp_sleep.h"
#endif

// Set by initCamera() so the rest of the sketch knows how many buffers are in
// flight, which decides how many frames we have to drop to get a fresh one.
static int g_fbCount = 1;
static unsigned long g_lastCaptureMs = 0;
static int g_consecutiveUploadFailures = 0;
// Last moment the radio was known good. Rebooting is keyed off how long we have
// been off the network, not off a failure count: a router that is down for ten
// minutes should cost us one reboot, not one per retry.
static unsigned long g_lastWifiOkMs = 0;

// ---------------------------------------------------------------------------
// Wi-Fi
// ---------------------------------------------------------------------------

static bool joinWifi(unsigned long timeoutMs) {
  WiFi.persistent(false);  // don't wear out flash rewriting the same creds
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);  // modem sleep adds seconds of latency to each POST
  WiFi.setAutoReconnect(true);
  WiFi.setHostname(DEVICE_ID);
  WiFi.setTxPower(WIFI_TX_POWER);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  Serial.print("[wifi] connecting");
  const unsigned long startedAt = millis();

  while (WiFi.status() != WL_CONNECTED) {
    if (millis() - startedAt > timeoutMs) {
      Serial.println(" timeout");
      return false;
    }
    delay(250);
    Serial.print(".");
  }

  Serial.println();
  Serial.printf("[wifi] connected  ip=%s  rssi=%d dBm\n", WiFi.localIP().toString().c_str(), WiFi.RSSI());
  g_lastWifiOkMs = millis();
  return true;
}

// Returns false if the radio is still down.
//
// Rebooting does not fix a router that is off, so we only do it once we have
// been unreachable for WIFI_REBOOT_AFTER_MS — long enough that the likely cause
// is a wedged Wi-Fi stack on our side rather than an outage on theirs.
static bool ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) {
    g_lastWifiOkMs = millis();
    return true;
  }

  Serial.println("[wifi] link lost, rejoining");
  WiFi.disconnect(false, true);
  delay(300);

  if (joinWifi(WIFI_CONNECT_TIMEOUT_MS)) return true;

  const unsigned long offlineFor = millis() - g_lastWifiOkMs;
  Serial.printf("[wifi] offline for %lu s\n", offlineFor / 1000);

  if (offlineFor >= WIFI_REBOOT_AFTER_MS) {
    Serial.println("[wifi] offline too long, rebooting");
    delay(200);
    ESP.restart();
  }
  return false;
}

// ---------------------------------------------------------------------------
// Camera
// ---------------------------------------------------------------------------

static void applySensorSettings() {
  sensor_t *s = esp_camera_sensor_get();
  if (!s) return;

  // OV2640 defaults are tuned for indoor portraits. These are the outdoor
  // daylight settings: let the sensor drive exposure/gain/white balance, but
  // cap the gain so we get noise-free frames instead of bright mush.
  s->set_whitebal(s, 1);
  s->set_awb_gain(s, 1);
  s->set_wb_mode(s, 0);  // 0 = auto
  s->set_exposure_ctrl(s, 1);
  s->set_aec2(s, 1);  // finer-grained auto exposure
  s->set_ae_level(s, 0);
  s->set_gain_ctrl(s, 1);
  s->set_gainceiling(s, GAINCEILING_4X);

  s->set_bpc(s, 1);   // black pixel correction
  s->set_wpc(s, 1);   // white pixel correction
  s->set_lenc(s, 1);  // lens shading correction — fixes dark/purple corners
  s->set_dcw(s, 1);
  s->set_raw_gma(s, 1);

  s->set_brightness(s, 0);
  s->set_contrast(s, 0);
  s->set_saturation(s, 0);

  s->set_vflip(s, CAMERA_VFLIP);
  s->set_hmirror(s, CAMERA_HMIRROR);
}

// Throw away the first frames after init. The sensor emits garbage (green or
// striped) frames until its PLL locks and AEC/AWB converge.
static void warmUpCamera() {
  for (int i = 0; i < WARMUP_FRAMES; i++) {
    camera_fb_t *fb = esp_camera_fb_get();
    if (fb) esp_camera_fb_return(fb);
    delay(WARMUP_FRAME_DELAY_MS);
  }
}

static esp_err_t tryCameraInit(framesize_t frameSize, int jpegQuality, int xclkHz, int fbCount) {
  // Zero-initialise: camera_config_t has fields this sketch does not set
  // (sccb_i2c_port, fb_location on some cores, ...) and stack garbage in them
  // is a classic cause of esp_camera_init returning 0x105 / 0x20004.
  camera_config_t config = {};

  config.ledc_channel = LEDC_CHANNEL_0;
  config.ledc_timer = LEDC_TIMER_0;

  config.pin_d0 = Y2_GPIO_NUM;
  config.pin_d1 = Y3_GPIO_NUM;
  config.pin_d2 = Y4_GPIO_NUM;
  config.pin_d3 = Y5_GPIO_NUM;
  config.pin_d4 = Y6_GPIO_NUM;
  config.pin_d5 = Y7_GPIO_NUM;
  config.pin_d6 = Y8_GPIO_NUM;
  config.pin_d7 = Y9_GPIO_NUM;

  config.pin_xclk = XCLK_GPIO_NUM;
  config.pin_pclk = PCLK_GPIO_NUM;
  config.pin_vsync = VSYNC_GPIO_NUM;
  config.pin_href = HREF_GPIO_NUM;
  config.pin_sccb_sda = SIOD_GPIO_NUM;
  config.pin_sccb_scl = SIOC_GPIO_NUM;
  config.pin_pwdn = PWDN_GPIO_NUM;
  config.pin_reset = RESET_GPIO_NUM;
  config.sccb_i2c_port = -1;  // let the driver pick a free I2C port

  config.xclk_freq_hz = xclkHz;
  config.pixel_format = PIXFORMAT_JPEG;
  config.frame_size = frameSize;
  config.jpeg_quality = jpegQuality;
  config.fb_count = fbCount;

  if (psramFound()) {
    config.fb_location = CAMERA_FB_IN_PSRAM;
    config.grab_mode = CAMERA_GRAB_LATEST;
  } else {
    config.fb_location = CAMERA_FB_IN_DRAM;
    config.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
  }

  return esp_camera_init(&config);
}

static void initCamera() {
  const bool hasPsram = psramFound();
  const framesize_t frameSize = hasPsram ? FRAME_SIZE_PSRAM : FRAME_SIZE_NO_PSRAM;
  const int jpegQuality = hasPsram ? JPEG_QUALITY_PSRAM : JPEG_QUALITY_NO_PSRAM;
  g_fbCount = hasPsram ? 2 : 1;

  Serial.printf("[cam] psram=%s\n", hasPsram ? "yes" : "no");

  esp_err_t err = tryCameraInit(frameSize, jpegQuality, XCLK_FREQ_HZ, g_fbCount);

  // Fallback ladder for flaky sensor modules: first drop the XCLK (some OV2640
  // clones do not lock at 20 MHz), then drop to a frame size that always fits.
  if (err != ESP_OK) {
    Serial.printf("[cam] init failed: 0x%x — retrying at %d MHz\n", err, XCLK_FREQ_FALLBACK_HZ / 1000000);
    esp_camera_deinit();
    delay(500);
    err = tryCameraInit(frameSize, jpegQuality, XCLK_FREQ_FALLBACK_HZ, g_fbCount);
  }

  if (err != ESP_OK) {
    Serial.printf("[cam] init failed: 0x%x — retrying at QVGA\n", err);
    esp_camera_deinit();
    delay(500);
    g_fbCount = 1;
    err = tryCameraInit(FRAMESIZE_QVGA, JPEG_QUALITY_NO_PSRAM, XCLK_FREQ_FALLBACK_HZ, g_fbCount);
  }

  if (err != ESP_OK) {
    Serial.printf("[cam] init failed for good: 0x%x\n", err);
    Serial.println("[cam] check the ribbon cable seating and the 5V supply, then power-cycle");
    delay(5000);
    ESP.restart();
  }

  applySensorSettings();
  warmUpCamera();

  sensor_t *s = esp_camera_sensor_get();
  Serial.printf("[cam] ready  sensor=0x%x  frame=%d  fb_count=%d\n", s ? s->id.PID : 0, (int)frameSize, g_fbCount);
}

// With fb_count > 1 the driver hands back whatever is at the head of the queue,
// which is the frame captured *before* this call. Drop that many buffers so the
// image we upload is what the camera sees now, not what it saw 30 s ago.
static camera_fb_t *captureFresh() {
  for (int i = 0; i < g_fbCount - 1; i++) {
    camera_fb_t *stale = esp_camera_fb_get();
    if (!stale) return nullptr;
    esp_camera_fb_return(stale);
  }

  camera_fb_t *fb = esp_camera_fb_get();
  if (!fb) return nullptr;

  // A JPEG always starts with SOI (FFD8) and ends with EOI (FFD9). Anything
  // else is a truncated DMA transfer and would land on the server as a corrupt
  // file, so drop it here and let the next cycle retry.
  const bool looksLikeJpeg = fb->len > 4 && fb->buf[0] == 0xFF && fb->buf[1] == 0xD8 &&
                             fb->buf[fb->len - 2] == 0xFF && fb->buf[fb->len - 1] == 0xD9;
  if (!looksLikeJpeg) {
    Serial.printf("[cam] discarding malformed frame (%u bytes)\n", fb->len);
    esp_camera_fb_return(fb);
    return nullptr;
  }

  return fb;
}

// ---------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------

static int readBatteryMillivolts() {
#if BATTERY_ADC_PIN >= 0
  // Average a few samples — the ESP32 ADC is noisy.
  uint32_t total = 0;
  for (int i = 0; i < 8; i++) total += analogReadMilliVolts(BATTERY_ADC_PIN);
  return (int)((total / 8) * BATTERY_DIVIDER_RATIO);
#else
  return -1;
#endif
}

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

static int postImage(camera_fb_t *fb) {
  // Deliberately no client.setTimeout() here: it takes seconds on ESP32 core 2.x
  // and milliseconds on 3.x, so any constant is wrong on one of them. HTTPClient
  // pushes its own timeout down to the client, and that one is milliseconds on
  // both.
  WiFiClient client;

  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);
  http.setConnectTimeout(HTTP_TIMEOUT_MS);
  http.setReuse(false);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);

  if (!http.begin(client, SERVER_URL)) {
    Serial.println("[http] begin failed — is SERVER_URL a valid http:// URL?");
    return -1000;
  }

  http.addHeader("Content-Type", "image/jpeg");
  http.addHeader("Connection", "close");
  http.addHeader("x-device", DEVICE_ID);
  http.addHeader("x-firmware", FIRMWARE_VERSION);
  http.addHeader("x-rssi", String(WiFi.RSSI()));
  http.addHeader("x-free-heap", String(ESP.getFreeHeap()));
  http.addHeader("x-uptime-ms", String(millis()));
  http.addHeader("x-width", String(fb->width));
  http.addHeader("x-height", String(fb->height));

  const int batteryMv = readBatteryMillivolts();
  if (batteryMv >= 0) http.addHeader("x-battery-mv", String(batteryMv));

  if (strlen(DEVICE_TOKEN) > 0) http.addHeader("x-device-token", DEVICE_TOKEN);

  const int status = http.POST(fb->buf, fb->len);

  if (status > 0) {
    // The server answers with the classification result, so the serial log is
    // enough to tell whether the whole pipeline works.
    const String body = http.getString();
    Serial.printf("[http] %d %s\n", status, body.c_str());
  } else {
    Serial.printf("[http] failed: %s\n", http.errorToString(status).c_str());
  }

  http.end();
  client.stop();
  return status;
}

static bool uploadWithRetry(camera_fb_t *fb) {
  unsigned long backoff = HTTP_RETRY_BASE_MS;

  for (int attempt = 1; attempt <= HTTP_MAX_ATTEMPTS; attempt++) {
    if (!ensureWifi()) return false;

    const int status = postImage(fb);
    if (status == 200 || status == 201 || status == 202) return true;

    // 4xx means the server understood us and said no — a bad token or an
    // oversized frame. Retrying identical bytes cannot help.
    if (status >= 400 && status < 500) {
      Serial.printf("[http] server rejected the frame (%d), not retrying\n", status);
      return false;
    }

    if (attempt < HTTP_MAX_ATTEMPTS) {
      Serial.printf("[http] attempt %d/%d failed, retrying in %lu ms\n", attempt, HTTP_MAX_ATTEMPTS, backoff);
      delay(backoff);
      backoff *= 2;
    }
  }

  return false;
}

static void captureAndUpload() {
  camera_fb_t *fb = captureFresh();
  if (!fb) {
    Serial.println("[cam] capture failed");
    return;
  }

  Serial.printf("[cam] frame %ux%u  %u bytes  heap=%u  rssi=%d\n", fb->width, fb->height, fb->len, ESP.getFreeHeap(),
                WiFi.RSSI());

  const bool ok = uploadWithRetry(fb);
  esp_camera_fb_return(fb);  // always return the buffer, success or not

  if (ok) {
    g_consecutiveUploadFailures = 0;
  } else {
    g_consecutiveUploadFailures++;
    Serial.printf("[http] upload failed (%d in a row)\n", g_consecutiveUploadFailures);
  }
}

// ---------------------------------------------------------------------------
// Flash LED
// ---------------------------------------------------------------------------

static void flashOn() {
#if FLASH_LED_ENABLED && defined(LED_GPIO_NUM)
  analogWrite(LED_GPIO_NUM, FLASH_LED_DUTY);
  delay(120);  // give AEC a moment to react to the new light
#endif
}

static void flashOff() {
#if FLASH_LED_ENABLED && defined(LED_GPIO_NUM)
  analogWrite(LED_GPIO_NUM, 0);
#endif
}

// ---------------------------------------------------------------------------
// Sleep
// ---------------------------------------------------------------------------

#if DEEP_SLEEP_ENABLED
static void goToDeepSleep() {
  Serial.printf("[power] deep sleep for %lu ms\n", CAPTURE_INTERVAL_MS);
  Serial.flush();

  esp_sleep_enable_timer_wakeup((uint64_t)CAPTURE_INTERVAL_MS * 1000ULL);
#if PIR_ENABLED
  esp_sleep_enable_ext0_wakeup((gpio_num_t)PIR_PIN, 1);
#endif

  esp_camera_deinit();
  WiFi.disconnect(true);
  esp_deep_sleep_start();
}
#endif

// ---------------------------------------------------------------------------
// Arduino entry points
// ---------------------------------------------------------------------------

void setup() {
#if DISABLE_BROWNOUT_DETECTOR
  WRITE_PERI_REG(RTC_CNTL_BROWN_OUT_REG, 0);
#endif

  Serial.begin(115200);
  delay(500);

  Serial.println();
  Serial.printf("[boot] birdoe %s  device=%s\n", FIRMWARE_VERSION, DEVICE_ID);
  Serial.printf("[boot] reset reason=%d  heap=%u\n", (int)esp_reset_reason(), ESP.getFreeHeap());

#if PIR_ENABLED
  pinMode(PIR_PIN, INPUT);
#endif

  // Camera first: if the sensor is dead we want to know before spending 30 s
  // failing to join Wi-Fi, and initialising the camera under a settled supply
  // is more reliable than doing it while the radio is ramping up.
  initCamera();

  // Start the offline clock now, so a box that boots while the router is down
  // waits WIFI_REBOOT_AFTER_MS in loop() rather than rebooting every 30 s.
  g_lastWifiOkMs = millis();
  if (!joinWifi(WIFI_CONNECT_TIMEOUT_MS)) {
    Serial.println("[wifi] initial connect failed — will keep retrying");
  }

  Serial.println("[boot] ready");

#if DEEP_SLEEP_ENABLED
  // In deep-sleep mode every wake is a fresh boot: capture once, then sleep.
  flashOn();
  captureAndUpload();
  flashOff();
  goToDeepSleep();
#endif
}

void loop() {
#if DEEP_SLEEP_ENABLED
  // Unreachable — setup() always ends in deep sleep.
  delay(1000);
#else
  const unsigned long now = millis();

#if PIR_ENABLED
  const bool motion = digitalRead(PIR_PIN) == HIGH;
  const bool cooledDown = now - g_lastCaptureMs >= PIR_COOLDOWN_MS;
  const bool heartbeatDue = PIR_HEARTBEAT_MS > 0 && now - g_lastCaptureMs >= PIR_HEARTBEAT_MS;
  const bool shouldCapture = (motion && cooledDown) || heartbeatDue;
#else
  // Subtracting unsigned millis() this way stays correct across the ~49 day
  // rollover, unlike comparing `now > next`.
  const bool shouldCapture = g_lastCaptureMs == 0 || now - g_lastCaptureMs >= CAPTURE_INTERVAL_MS;
#endif

  if (shouldCapture) {
    g_lastCaptureMs = millis();
    flashOn();
    captureAndUpload();
    flashOff();
  }

  delay(50);  // yields to the Wi-Fi and idle tasks
#endif
}
