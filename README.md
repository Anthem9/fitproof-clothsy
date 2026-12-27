# FitProof — Return-Proof Virtual Fitting Room, Inclusive Fit-Confidence Engine & Capsule Stylist powered by Clothsy AI

**Built for [HackTheFashion Global'26](https://hackthefashion-global-26.devpost.com/) (Devpost)** — uniting **Track 1 (Try-On Commerce)**, **Track 2 (Styling & Wardrobe)**, and **Track 3 (Fashion for Everyone)** on top of the official [`clothsy-ai@0.1.1`](https://www.npmjs.com/package/clothsy-ai) TypeScript SDK.

---

## Why FitProof Exists

Online apparel suffers a **24–38% return rate**, driven primarily by fit uncertainty, invisible fabric drape, and color/layering mismatches. A bare "Try It On" button wrapping a single API call does not solve merchant return economics or shopper trust.

**FitProof** turns Clothsy AI's virtual try-on API into a complete, return-proof commerce engine:

1. **Consent-First Ephemeral Photo Vault & Pre-Upload EXIF Stripper (`src/image-codec.mjs`)**
   - Requires a cryptographically hashed shopper consent receipt (`POST /api/consent`) before any upload or try-on (enforcing Clothsy's `403 CONSENT_REQUIRED` policy).
   - Strips privacy-sensitive **JPEG `APP1/EXIF` + `COM`** and **PNG `tEXt`/`eXIf`/`iTXt`/`tIME`** metadata (GPS coordinates, camera model, timestamps) **before** bytes leave your server for Clothsy's 0-credit 24-hour `POST /api/v1/images` endpoint.
2. **Official `clothsy-ai@0.1.1` Server-Side SDK + Credit-Saving Deduplication Cache (`src/fitproof-service.mjs`)**
   - Keeps `CLOTHSY_API_KEY` strictly server-side (never exposed to browser JavaScript).
   - Uses `clothsy.account.credits()` as a free pre-flight guardrail/circuit-breaker before shoppers ever hit `402 INSUFFICIENT_CREDITS`.
   - Caches `(personSha256, garmentId, layerKey)` looks within the 24-hour TTL and passes deterministic `Idempotency-Key` headers so revisiting or sharing a look consumes **0 additional Clothsy credits**.
3. **Multi-Garment Outfit Layering Chain (`POST /api/tryons/chain`)**
   - Chains two Clothsy try-on calls (`Shopper + Base Top` -> `Step 1 Rendered Result + Outerwear`) while reusing cached base renders for 0 extra credits.
4. **Inclusive XS–4XL Anthropometric Fit-Confidence & Return-Risk Engine (`src/fit-engine.mjs`)**
   - Evaluates **XS through 4XL** plus **Petite / Standard / Tall** proportions across 4 body zones (Shoulder, Chest/Bust, Waist, Hip) accounting for fabric stretch % and silhouette ease.
   - Scores **Adaptive Fashion** compatibility (`magneticClosures`, `seatedCut`, `flatSensorySeams`, `oneHandZipper`, `adjustableWaist`) and models avoided return rate, reverse-logistics USD savings, and CO2e saved per order.
5. **Wear-What-You-Own Capsule Stylist (`src/capsule-engine.mjs`)**
   - Optimizes perceptual HSL color harmony, 30-day cost-per-wear, and minimum Clothsy AI credits needed to validate an entire capsule wardrobe.
6. **IPTC/XMP AI Content Label Auditor (`verifyAiContentLabel`)**
   - Audits every returned try-on PNG/JPEG/WebP buffer for Clothsy AI's documented XMP transparency metadata (`iptcExt:DigitalSourceType = compositeWithTrainedAlgorithmicMedia`, `dc:description`, `xmp:CreatorTool = Clothsy AI`, zero leaked shopper PII).
7. **Zero-CDN Self-Contained Interactive Workbench (`docs/index.html`) + Embeddable Storefront Widget (`/api/widget.js`)**
   - Works standalone on GitHub Pages with zero external CDN dependencies AND upgrades seamlessly to live backend API execution when served by `npm start`.

---

## Architecture

```
Browser Workbench (docs/index.html) / Storefront Widget (/api/widget.js)
        │  (zero API keys in browser)
        ▼
FitProof Node.js Server (src/server.mjs)
  ├── Consent Ledger & 24h Ephemeral Token Gate (src/fitproof-service.mjs)
  ├── Pre-Upload EXIF/PII Privacy Stripper (src/image-codec.mjs)
  ├── Inclusive XS-4XL Fit & Return-Risk Engine (src/fit-engine.mjs)
  ├── Capsule Harmony & Credit Optimizer (src/capsule-engine.mjs)
  ├── Look Deduplication Cache & Pre-Flight Credit Guardrail
  ├── Official `clothsy-ai@0.1.1` SDK (images.upload, tryons.create/waitFor/run, account.credits)
  └── Post-Render IPTC/XMP AI Content Label Verifier
        │
        ├── LIVE MODE (when CLOTHSY_API_KEY is set):
        │     https://api.clothsyai.fabricvton.com/api/v1
        └── ZERO-KEY LOCAL STUDIO MODE (default when CLOTHSY_API_KEY is unset):
              src/local-clothsy-server.mjs (wire-fidelity Clothsy v1 loopback server)
```

---

## Quickstart (Zero Spend)

Requires **Node.js 18.18+** (tested on Node v25.0.0). Only 1 runtime dependency: the official `clothsy-ai@0.1.1` SDK.

```bash
# 1. Install the official Clothsy AI SDK
npm install

# 2. Run the full automated test suite (15/15 tests covering SDK, EXIF strip, IPTC XMP, Fit Engine, Capsule, HTTP API)
npm test

# 3. Run the end-to-end CLI showcase
npm run demo

# 4. Launch the interactive full-stack Fitting Room Workbench (zero-key local mode)
npm start
# Open http://127.0.0.1:3080 in your browser
```

### Switching to Live Clothsy AI Production API (20 Free Credits, No Card Required)

1. Sign in to the [Clothsy AI Platform](https://clothsyai.fabricvton.com/docs/api/quickstart) with Google, open **Developer API**, and click **Create API key** (20 free credits, no credit card required).
2. Export your key server-side and launch:

```bash
export CLOTHSY_API_KEY="clothsy_live_..."
npm start
```

FitProof automatically detects `CLOTHSY_API_KEY`, switches from `local-emulation` to `live` mode targeting `https://api.clothsyai.fabricvton.com/api/v1`, checks your live credit balance via `clothsy.account.credits()`, and serves live try-on renders while preserving your credit budget via the deduplication cache.

---

## REST API Endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/health` | Runtime mode (`live` vs `local-emulation`), SDK version, live credit count |
| `GET` | `/api/account` | Free Clothsy credit check + low-balance warning + storefront CTA circuit-breaker |
| `GET` | `/api/catalog` | 12 inclusive XS–4XL garments (filter by `category`, `adaptiveOnly`, `occasion`) |
| `POST` | `/api/consent` | Issue SHA-256 shopper consent receipt (`accepted: true` required) |
| `POST` | `/api/uploads/person` | Validate JPEG/PNG (&le;4 MB), strip EXIF/PII, upload to Clothsy (0 credits, 24h TTL) |
| `POST` | `/api/fit/analyze` | Deterministic XS–4XL size recommendation, 4-zone ease map & return-risk reduction |
| `POST` | `/api/tryons` | Consent-gated, deduplicated try-on via `clothsy-ai` SDK + IPTC AI-label audit |
| `POST` | `/api/tryons/chain` | 2-layer outfit chain (Base + Outerwear) reusing cached base renders |
| `POST` | `/api/wardrobe/capsule` | Wear-what-you-own capsule harmony planner & credit-optimal try-on sequence |
| `GET` | `/api/analytics/roi` | Credits spent/saved, cache hit efficiency %, merchant USD & CO2e savings |
| `GET` | `/api/widget.js` | Drop-in storefront button snippet (`FitProofWidget.mount(...)`) |

---

## Verification Summary

Run `npm run verify` to reproduce `VERIFICATION_LOG.txt`:
- **15 / 15 automated tests passing** (`node --test test/*.test.mjs`, ~203 ms total)
- Official `clothsy-ai@0.1.1` SDK verified over real HTTP across `account.credits()`, `images.upload()`, `tryons.create()`, `tryons.waitFor()`, `tryons.run()`, idempotency replay, automatic credit refund on `TryOnFailedError`, `AuthenticationError` (401), `InsufficientCreditsError` (402), `ValidationError` (400/403), and `friendlyMessage()`
- Zero-CDN `docs/index.html` verified for immediate GitHub Pages hosting

## License

MIT — see [LICENSE](./LICENSE).
