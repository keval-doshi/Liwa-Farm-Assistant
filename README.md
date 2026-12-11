# Liwa Farm Assistant

A small, authenticated API and WhatsApp service for date farms in Liwa. It sends daily ET0-based irrigation and RO/well-water blending guidance, accepts salinity readings and frond pickup requests in WhatsApp, groups nearby same-day pickups, and reports measured weekly impact.

## Run locally

Requires Node.js 20 or newer. No third-party npm packages are needed.

```sh
npm test
API_TOKEN='replace-with-a-long-random-value' npm start
```

The API binds to `127.0.0.1:3000` by default. Set `HOST`, `PORT`, and `DATA_FILE` to change the bind address, port, or JSON state file. Keep the data file private: it contains farmer phone numbers, coordinates, and farm measurements. The file is created with owner-only permissions and `data/` is excluded from Git.

Configure these environment variables for WhatsApp delivery:

| Variable | Purpose |
| --- | --- |
| `API_TOKEN` | Required; pass it in the HTTP Authorization header. |
| `WHATSAPP_ACCESS_TOKEN` | Meta WhatsApp Cloud API access token |
| `WHATSAPP_PHONE_NUMBER_ID` | Meta Cloud API phone number ID |
| `WHATSAPP_API_VERSION` | Optional Graph API version; defaults to `v22.0` |
| `WHATSAPP_TEMPLATE_NAME` | Approved WhatsApp template name for proactive messages |
| `WHATSAPP_TEMPLATE_LANGUAGE` | Template language code; defaults to `en_US` |
| `WHATSAPP_APP_SECRET` | Meta app secret used to verify inbound webhook signatures |
| `WHATSAPP_VERIFY_TOKEN` | Secret chosen when configuring Meta webhook verification |
| `DAILY_SEND_HOUR_UTC` | Daily send time in UTC, from 0 to 23; defaults to 05:00 |

Point the Meta WhatsApp webhook at `/webhook` and subscribe to incoming messages. The callback validates Meta's `X-Hub-Signature-256` signature. `/health` is a public liveness check; all other API routes use the configured API token except the signed `/webhook` callback and its verification handshake.

For proactive daily delivery, configure an approved Meta message template with one body-text parameter and set its name and language above. Without a template, the sender uses a regular text message, which is only suitable during an open WhatsApp customer-service window.

## Farm setup

Create each farm once through the authenticated API. Use agronomist-approved crop and water settings; coordinates are used only to request the local forecast.

```sh
AUTH_SCHEME='Bearer'
curl -X POST http://127.0.0.1:3000/farms \
  -H "Authorization: ${AUTH_SCHEME} ${API_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Example farm",
    "phone": "+971501234567",
    "latitude": 23.65,
    "longitude": 53.72,
    "areaHa": 1,
    "cropCoefficient": 0.9,
    "irrigationEfficiency": 0.85,
    "wellEc": 8,
    "roEc": 0.5,
    "targetEc": 2,
    "baselineDailyLitres": 100000,
    "effectiveRainFraction": 0.8
  }'
```

`baselineDailyLitres` is the farm's pre-assistant daily water-use baseline. `effectiveRainFraction` is the fraction of forecast rain treated as effective; it defaults to 0.8 and can be set using local agronomic advice.

## WhatsApp and API workflows

- Every day at the configured UTC hour, the service fetches ET0 and precipitation from Open-Meteo and sends each farm a concise irrigation and water-blend message. Successful messages are deduplicated by farm and forecast date.
- Farmers can send `EC 6.5` to update the well-water EC reading, or `PICKUP 2026-12-15 120` to request a 120 kg frond pickup on that date. The service replies with a confirmation or supported command syntax.
- `GET /farms/{id}/advice` previews an individual forecast. `POST /farms/{id}/advice` sends it immediately.
- `POST /pickups` accepts `{ "farmId": "...", "pickupDate": "YYYY-MM-DD", "kilograms": 120 }`. Same-day requests within 20 km of a route's first farm are grouped. `GET /pickups/routes?date=YYYY-MM-DD` lists grouped requests.
- After collection, `POST /pickups/{id}/collection` with `{ "collectionDate": "YYYY-MM-DD", "collectedKg": 115 }` records the actual collected weight.
- `POST /water-logs` records a farmer's measured daily water use: `{ "farmId": "...", "date": "YYYY-MM-DD", "litres": 80000 }`.
- `GET /impact/weekly?startDate=YYYY-MM-DD` (Monday required) reports water savings against the configured baseline for recorded days, number of days measured, and confirmed frond kilograms collected. Missing water readings are not counted as measured days.

All API routes apart from `/health` require the configured API token in the Authorization header. The service has no farmer app or registration UI; farm setup and impact review use this API.

## Calculation notes and pilot safeguards

Daily gross irrigation is calculated as `max(0, ET0 × crop coefficient − effective rain) × farm area in m² ÷ irrigation efficiency`. The water blend uses a linear EC mixing estimate between the configured RO and well readings. Both calculations depend on accurate local settings and meter readings; farmers should confirm these with an agronomist before acting. The output is decision support, not a substitute for farm-specific agronomic advice.

The weekly water-savings figure is a baseline comparison based on entered water-meter readings; it is not independently verified. Frond impact counts only recorded collected weight, not booked weight. For the hackathon pilot, validate settings with at least two real Liwa farms, record each farm's baseline and daily water readings, and obtain recycler-confirmed collection weights before reporting impact or partnership claims.
