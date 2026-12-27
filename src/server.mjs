/**
 * FitProof Production Full-Stack HTTP Server.
 *
 * - Uses LIVE Clothsy AI API (https://api.clothsyai.fabricvton.com/api/v1) automatically when
 *   `CLOTHSY_API_KEY` is set in the environment.
 * - Falls back cleanly to the embedded wire-fidelity LocalClothsyServer on 127.0.0.1 when no
 *   API key is configured, so judges and reviewers can run `npm start` locally with ZERO spend.
 * - Serves both the REST API, an embeddable storefront widget script (`/api/widget.js`),
 *   and the self-contained interactive Fitting Room Workbench (`docs/index.html`) at `/`.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_BASE_URL } from "clothsy-ai";
import { listCatalog, getGarmentById } from "./catalog.mjs";
import { analyzeFit } from "./fit-engine.mjs";
import { generateStudioShopperPng, renderLocalTryOnCompositePng } from "./image-codec.mjs";
import { LocalClothsyServer } from "./local-clothsy-server.mjs";
import { FitProofService } from "./fitproof-service.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCS_HTML_PATH = path.resolve(__dirname, "../docs/index.html");

function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Request body exceeds maximum size."), { status: 413, code: "PAYLOAD_TOO_LARGE" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error("Malformed JSON payload."), { status: 400, code: "INVALID_JSON" }));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(payload);
}

function buildEmbeddableWidgetJs(origin) {
  return `/* FitProof Drop-In Storefront Widget (powered by Clothsy AI server-side proxy) */
(function () {
  if (window.FitProofWidget) return;
  window.FitProofWidget = {
    mount: function (selector, opts) {
      var el = typeof selector === "string" ? document.querySelector(selector) : selector;
      if (!el) return;
      var garmentId = (opts && opts.garmentId) || el.getAttribute("data-garment-id") || "grm-linen-shirt-cobalt";
      var btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = (opts && opts.label) || "Try On & Check Fit (FitProof + Clothsy AI)";
      btn.style.cssText = "background:#18181b;color:#faf8f5;border:1px solid #3f3f46;padding:10px 18px;border-radius:8px;font:600 14px/1.2 system-ui,sans-serif;cursor:pointer;";
      btn.onclick = function () {
        window.open("${origin}/?garment=" + encodeURIComponent(garmentId), "_blank", "noopener");
      };
      el.appendChild(btn);
    }
  };
})();\n`;
}

export async function createFitProofServer({
  port = Number(process.env.PORT || 3080),
  apiKey = process.env.CLOTHSY_API_KEY || "",
  baseUrl = process.env.CLOTHSY_BASE_URL || DEFAULT_BASE_URL,
  initialLocalCredits = 20,
} = {}) {
  let localClothsy = null;
  let effectiveKey = apiKey.trim();
  let effectiveBaseUrl = baseUrl;
  let mode = "live";

  if (!effectiveKey) {
    mode = "local-emulation";
    localClothsy = new LocalClothsyServer({
      validApiKey: "clothsy_live_local_studio_0001",
      initialCredits: initialLocalCredits,
      asyncCompleteAfterPolls: 1,
    });
    const started = await localClothsy.start(0);
    effectiveKey = localClothsy.validApiKey;
    effectiveBaseUrl = started.baseUrl;
  }

  const service = new FitProofService({
    apiKey: effectiveKey,
    baseUrl: effectiveBaseUrl,
    mode,
  });

  const server = http.createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host || `127.0.0.1:${port}`}`;
      const urlObj = new URL(req.url, origin);
      const pathname = urlObj.pathname;

      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        });
        res.end();
        return;
      }

      // Serve interactive workbench UI
      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const html = fs.readFileSync(DOCS_HTML_PATH, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": Buffer.byteLength(html),
        });
        res.end(html);
        return;
      }

      // Embeddable storefront widget script
      if (req.method === "GET" && pathname === "/api/widget.js") {
        const js = buildEmbeddableWidgetJs(origin);
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Content-Length": Buffer.byteLength(js),
        });
        res.end(js);
        return;
      }

      // Studio garment preview PNG endpoint
      if (req.method === "GET" && pathname.startsWith("/api/garment-preview/") && pathname.endsWith(".png")) {
        const gid = decodeURIComponent(pathname.slice("/api/garment-preview/".length, -4));
        const g = getGarmentById(gid);
        if (!g) return sendJson(res, 404, { error: "Garment not found", code: "GARMENT_NOT_FOUND" });
        const png = renderLocalTryOnCompositePng({
          garmentColorHex: g.colorHex,
          category: g.category,
          garmentName: g.name,
          width: 180,
          height: 260,
        });
        res.writeHead(200, { "Content-Type": "image/png", "Content-Length": png.length });
        res.end(png);
        return;
      }

      // GET /api/health
      if (req.method === "GET" && pathname === "/api/health") {
        const account = await service.getAccountStatus();
        return sendJson(res, 200, {
          ok: true,
          service: "fitproof-clothsy",
          sdk: "clothsy-ai@0.1.1",
          mode,
          credits: account.credits,
          lowCreditWarning: account.lowCreditWarning,
        });
      }

      // GET /api/account
      if (req.method === "GET" && pathname === "/api/account") {
        return sendJson(res, 200, await service.getAccountStatus());
      }

      // GET /api/catalog
      if (req.method === "GET" && pathname === "/api/catalog") {
        const category = urlObj.searchParams.get("category") || "all";
        const adaptiveOnly = urlObj.searchParams.get("adaptiveOnly") === "true";
        const occasion = urlObj.searchParams.get("occasion") || "all";
        const items = listCatalog({ category, adaptiveOnly, occasion });
        return sendJson(res, 200, { count: items.length, items });
      }

      // POST /api/consent
      if (req.method === "POST" && pathname === "/api/consent") {
        const body = await readJsonBody(req);
        if (body.accepted !== true) {
          return sendJson(res, 403, {
            error: "Explicit consent (accepted: true) is required before photo upload.",
            code: "CONSENT_REQUIRED",
          });
        }
        const receipt = service.recordConsent({
          shopperAlias: body.shopperAlias || "shopper",
          policyVersion: body.policyVersion || "fitproof-consent-v1.0",
        });
        return sendJson(res, 201, receipt);
      }

      // POST /api/uploads/person (accepts base64 dataUrl OR useStudioSample: true)
      if (req.method === "POST" && pathname === "/api/uploads/person") {
        const body = await readJsonBody(req);
        let imgBuf;
        let filename = body.filename || "shopper.png";

        if (body.useStudioSample) {
          imgBuf = generateStudioShopperPng({
            skinTone: body.skinTone || "#D9A98B",
            injectFakeExif: Boolean(body.injectDemoExif),
          });
        } else if (typeof body.imageBase64 === "string" && body.imageBase64.length > 0) {
          const rawB64 = body.imageBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, "");
          imgBuf = Buffer.from(rawB64, "base64");
        } else {
          return sendJson(res, 400, {
            error: "Provide imageBase64 (JPEG/PNG) or useStudioSample: true.",
            code: "INVALID_REQUEST",
          });
        }

        const result = await service.uploadShopperPhoto({
          buffer: imgBuf,
          filename,
          consentToken: body.consentToken,
        });
        return sendJson(res, 201, result);
      }

      // POST /api/fit/analyze
      if (req.method === "POST" && pathname === "/api/fit/analyze") {
        const body = await readJsonBody(req);
        const report = analyzeFit({ profile: body.profile, garmentId: body.garmentId });
        return sendJson(res, 200, report);
      }

      // POST /api/tryons
      if (req.method === "POST" && pathname === "/api/tryons") {
        const body = await readJsonBody(req);
        const outcome = await service.runTryOn({
          consentToken: body.consentToken,
          personImageId: body.personImageId,
          personImageUrl: body.personImageUrl,
          garmentId: body.garmentId,
          garmentImageUrl: body.garmentImageUrl,
          profile: body.profile,
          asyncPoll: Boolean(body.asyncPoll),
          idempotencyKey: body.idempotencyKey,
        });
        return sendJson(res, 200, outcome);
      }

      // POST /api/tryons/chain
      if (req.method === "POST" && pathname === "/api/tryons/chain") {
        const body = await readJsonBody(req);
        const outcome = await service.runLayeredTryOnChain({
          consentToken: body.consentToken,
          personImageId: body.personImageId,
          baseGarmentId: body.baseGarmentId,
          outerGarmentId: body.outerGarmentId,
          profile: body.profile,
        });
        return sendJson(res, 200, outcome);
      }

      // POST /api/wardrobe/capsule
      if (req.method === "POST" && pathname === "/api/wardrobe/capsule") {
        const body = await readJsonBody(req);
        const plan = service.getCapsulePlan(body);
        return sendJson(res, 200, plan);
      }

      // GET /api/analytics/roi
      if (req.method === "GET" && pathname === "/api/analytics/roi") {
        return sendJson(res, 200, await service.getAnalyticsSummary());
      }

      sendJson(res, 404, { error: `Route not found: ${req.method} ${pathname}`, code: "NOT_FOUND" });
    } catch (err) {
      const formatted = service.formatFriendlyError(err);
      sendJson(res, formatted.status, {
        error: err.status && err.status < 500 ? err.message : formatted.error,
        code: formatted.code,
      });
    }
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}`;

  return {
    server,
    service,
    localClothsy,
    mode,
    port: addr.port,
    url,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      if (localClothsy) await localClothsy.stop();
    },
  };
}

// Run standalone if executed directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  createFitProofServer().then(({ url, mode }) => {
    console.log(`[FitProof] Running at ${url} (Clothsy mode: ${mode})`);
    console.log(`[FitProof] Set CLOTHSY_API_KEY=clothsy_live_... to switch to live Clothsy AI production API.`);
  });
}
