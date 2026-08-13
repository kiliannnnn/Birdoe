// Copy this file to `secrets.h` and fill in your own values.
// `secrets.h` is gitignored so your Wi-Fi password never reaches the repository.
#pragma once

#define WIFI_SSID     "your-wifi-ssid"
#define WIFI_PASSWORD "your-wifi-password"

// Where the birdoe-api server is reachable, seen from the ESP32.
// Use the LAN IP of the machine running `npm run dev`, not "localhost".
#define SERVER_URL "http://192.168.1.10:3000/capture"

// Identifies this box in the API. Use a different id per camera.
#define DEVICE_ID "birdoe-01"

// Optional shared secret. Leave empty to disable auth.
// Must match BIRDOE_TOKEN in the server's .env.
#define DEVICE_TOKEN ""
