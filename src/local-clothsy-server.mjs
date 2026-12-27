/**
 * Wire-Fidelity Local Clothsy AI API v1 Emulation Server.
 *
 * Implements the exact Clothsy AI REST v1 specification so the official `clothsy-ai@0.1.1`
 * TypeScript SDK executes genuine HTTP requests locally with ZERO spend / ZERO external keys:
 *   - GET  /api/v1/account       -> { credits, scope }
 *   - POST /api/v1/images        -> 201 { id: "img_...", expiresAt } (multipart/form-data, <= 4 MB, JPEG/PNG)
 *   - POST /api/v1/tryons        -> 202 { id, status: "pending", pollUrl } (Idempotency-Key + consent: true)
 *   - POST /api/v1/tryons/sync   -> 200 { id, status: "success", resultUrl } (or failed with automatic credit refund)
 *   - GET  /api/v1/tryons/:id    -> 200 { id, status, resultUrl, message? }
 *   - GET  /i/:token.png         -> 200 image/png with authentic Clothsy IPTC/XMP AI content label
 */

import http from "node:http";
import crypto from "node:crypto";
import {
  MAX_CLOTHSY_IMAGE_BYTES,
  detectImageFormat,
  renderLocalTryOnCompositePng,
} from "./image-codec.mjs";
import { GARMENT_CATALOG } from "./catalog.mjs";

const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{8,128}$/;

function parseMultipartFile(rawBuf, contentTypeHeader) {
  const m = /boundary=([^;\s]+)/i.exec(contentTypeHeader || "");
  if (!m) return null;
  const boundary = m[1].replace(/^"|"$/g, "");
  const sep = Buffer.from(`--${boundary}`);
  const firstIdx = rawBuf.indexOf(sep);
  if (firstIdx === -1) return null;

  let pos = firstIdx + sep.length;
  while (pos < rawBuf.length) {
    if (rawBuf[pos] === 0x2d && rawBuf[pos + 1] === 0x2d) break; // -- closing boundary
    if (rawBuf[pos] === 0x0d && rawBuf[pos + 1] === 0x0a) pos += 2;
    const headerEnd = rawBuf.indexOf(Buffer.from("\r\n\r\n"), pos);
    if (headerEnd === -1) break;
    const headerStr = rawBuf.subarray(pos, headerEnd).toString("utf8");
    const bodyStart = headerEnd + 4;
    const nextBoundary = rawBuf.indexOf(sep, bodyStart);
    if (nextBoundary === -1) break;
    // Trim trailing \r\n before boundary
    const bodyEnd =
      rawBuf[nextBoundary - 2] === 0x0d && rawBuf[nextBoundary - 1] === 0x0a
        ? nextBoundary - 2
        : nextBoundary;
    if (/name="file"/i.test(headerStr)) {
      return rawBuf.subarray(bodyStart, bodyEnd);
    }
    pos = nextBoundary + sep.length;
  }
  return null;
}

function readBodyBuffer(req, maxBytes = MAX_CLOTHSY_IMAGE_BYTES + 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Payload too large"), { code: "IMAGE_TOO_LARGE", status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

export class LocalClothsyServer {
  constructor({
    validApiKey = "clothsy_live_local_demo_key_0001",
    initialCredits = 20,
    asyncCompleteAfterPolls = 1,
  } = {}) {
    this.validApiKey = validApiKey;
    this.credits = initialCredits;
    this.asyncCompleteAfterPolls = asyncCompleteAfterPolls;
    this.images = new Map(); // id -> { buffer, mimeType, expiresAt, garmentMeta? }
    this.tryons = new Map(); // id -> { id, status, resultUrl, resultToken, message?, pollsRemaining, failed }
    this.idempotency = new Map(); // key -> tryOnId
    this.results = new Map(); // token -> PNG Buffer
    this.server = null;
    this.baseUrl = null;
    this.origin = null;
  }

  async start(port = 0) {
    this.server = http.createServer((req, res) => {
      this.#handle(req, res).catch((err) => {
        const status = err.status || 500;
        const code = err.code || "INTERNAL_ERROR";
        sendJson(res, status, { error: err.message || "Internal server error", code });
      });
    });

    await new Promise((resolve) => this.server.listen(port, "127.0.0.1", resolve));
    const addr = this.server.address();
    this.origin = `http://127.0.0.1:${addr.port}`;
    this.baseUrl = `${this.origin}/api/v1`;
    return { origin: this.origin, baseUrl: this.baseUrl, port: addr.port };
  }

  async stop() {
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
  }

  #checkAuth(req, res) {
    const auth = req.headers.authorization || "";
    if (!auth.startsWith("Bearer ") || auth.slice(7).trim() !== this.validApiKey) {
      sendJson(res, 401, { error: "Invalid or revoked API key.", code: "INVALID_API_KEY" });
      return false;
    }
    return true;
  }

  #inferGarmentRenderProps(title = "", garmentImageId = null) {
    const lower = String(title || "").toLowerCase();
    const matched = GARMENT_CATALOG.find(
      (g) =>
        lower.includes(g.id.toLowerCase()) ||
        lower.includes(g.sku.toLowerCase()) ||
        lower.includes(g.name.toLowerCase())
    );
    if (matched) {
      return {
        garmentColorHex: matched.colorHex,
        category: matched.category,
        garmentName: matched.name,
      };
    }
    const stored = garmentImageId ? this.images.get(garmentImageId) : null;
    if (stored?.garmentMeta) return stored.garmentMeta;
    return {
      garmentColorHex: "#2B5B84",
      category: "top",
      garmentName: title || "Studio Garment",
    };
  }

  #createTryOnJob({ body, idempotencyKey, sync }) {
    // 1. Idempotency replay returns existing job without spending another credit
    if (this.idempotency.has(idempotencyKey)) {
      const existingId = this.idempotency.get(idempotencyKey);
      const existing = this.tryons.get(existingId);
      return { status: sync && existing.status !== "pending" ? 200 : 202, data: this.#publicTryOn(existing) };
    }

    if (body.consent !== true) {
      return {
        status: 403,
        data: { error: "Shopper consent: true is required before processing.", code: "CONSENT_REQUIRED" },
      };
    }

    // Validate imageId references if used
    for (const field of ["personImageId", "garmentImageId"]) {
      if (body[field]) {
        const rec = this.images.get(body[field]);
        if (!rec || Date.now() > Date.parse(rec.expiresAt)) {
          return {
            status: 400,
            data: { error: `Unknown or expired ${field}.`, code: "INVALID_IMAGE_ID" },
          };
        }
      }
    }

    if (this.credits <= 0) {
      return {
        status: 402,
        data: { error: "Your Clothsy AI account has 0 credits left.", code: "INSUFFICIENT_CREDITS" },
      };
    }

    // Deduct 1 credit upfront (refunded automatically if job fails, matching official docs)
    this.credits -= 1;

    const id = crypto.randomUUID();
    const shouldFail = String(body.title || "").includes("__FORCE_FAIL__");

    const renderProps = this.#inferGarmentRenderProps(body.title, body.garmentImageId);
    const secondaryMatch = /layer:([#0-9a-fA-F]{7})/.exec(String(body.title || ""));
    const resultToken = crypto.randomBytes(12).toString("hex");
    const pngBuf = renderLocalTryOnCompositePng({
      ...renderProps,
      secondaryLayerHex: secondaryMatch ? secondaryMatch[1] : null,
    });
    this.results.set(resultToken, pngBuf);

    const record = {
      id,
      status: sync ? (shouldFail ? "failed" : "success") : "pending",
      resultUrl: sync && !shouldFail ? `${this.origin}/i/${resultToken}.png` : null,
      resultToken,
      message: shouldFail ? "Please use a clear photo of one adult person." : undefined,
      shouldFail,
      pollsRemaining: sync ? 0 : this.asyncCompleteAfterPolls,
      refunded: false,
      createdAt: new Date().toISOString(),
    };

    if (sync && shouldFail) {
      this.credits += 1;
      record.refunded = true;
    }

    this.tryons.set(id, record);
    this.idempotency.set(idempotencyKey, id);

    if (sync) {
      return { status: 200, data: this.#publicTryOn(record) };
    }
    return {
      status: 202,
      data: {
        id: record.id,
        status: record.status,
        pollUrl: `/api/v1/tryons/${record.id}`,
      },
    };
  }

  #publicTryOn(record) {
    const out = {
      id: record.id,
      status: record.status,
      resultUrl: record.resultUrl,
    };
    if (record.message) out.message = record.message;
    return out;
  }

  async #handle(req, res) {
    const urlObj = new URL(req.url, this.origin || "http://127.0.0.1");
    const pathname = urlObj.pathname;

    // Public rendered image route (no auth required, matching Clothsy spec: "Anyone with the URL can load it")
    if (req.method === "GET" && pathname.startsWith("/i/") && pathname.endsWith(".png")) {
      const token = pathname.slice(3, -4);
      const png = this.results.get(token);
      if (!png) {
        sendJson(res, 404, { error: "Result image not found or expired.", code: "NOT_FOUND" });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": png.length,
        "Cache-Control": "public, max-age=86400",
      });
      res.end(png);
      return;
    }

    if (!this.#checkAuth(req, res)) return;

    // GET /api/v1/account
    if (req.method === "GET" && pathname === "/api/v1/account") {
      sendJson(res, 200, { credits: this.credits, scope: "account" });
      return;
    }

    // POST /api/v1/images
    if (req.method === "POST" && pathname === "/api/v1/images") {
      const raw = await readBodyBuffer(req);
      const fileBuf = parseMultipartFile(raw, req.headers["content-type"]);
      if (!fileBuf || fileBuf.length === 0) {
        sendJson(res, 400, { error: "Missing multipart file field.", code: "UNSUPPORTED_IMAGE" });
        return;
      }
      if (fileBuf.length > MAX_CLOTHSY_IMAGE_BYTES) {
        sendJson(res, 413, { error: "Image exceeds 4 MB limit.", code: "IMAGE_TOO_LARGE" });
        return;
      }
      const mimeType = detectImageFormat(fileBuf);
      if (mimeType !== "image/jpeg" && mimeType !== "image/png") {
        sendJson(res, 400, { error: "Only JPEG and PNG images are supported.", code: "UNSUPPORTED_IMAGE" });
        return;
      }
      const id = `img_${crypto.randomBytes(16).toString("base64url")}`;
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      this.images.set(id, { buffer: fileBuf, mimeType, expiresAt });
      sendJson(res, 201, { id, expiresAt });
      return;
    }

    // POST /api/v1/tryons or /api/v1/tryons/sync
    if (req.method === "POST" && (pathname === "/api/v1/tryons" || pathname === "/api/v1/tryons/sync")) {
      const idempotencyKey = req.headers["idempotency-key"];
      if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_RE.test(idempotencyKey)) {
        sendJson(res, 400, {
          error: "Missing or invalid Idempotency-Key header (8-128 chars [A-Za-z0-9_-]).",
          code: "MISSING_IDEMPOTENCY_KEY",
        });
        return;
      }
      const raw = await readBodyBuffer(req, 256 * 1024);
      let body;
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        sendJson(res, 400, { error: "Invalid JSON request body.", code: "INVALID_REQUEST" });
        return;
      }
      const result = this.#createTryOnJob({
        body,
        idempotencyKey,
        sync: pathname === "/api/v1/tryons/sync",
      });
      sendJson(res, result.status, result.data);
      return;
    }

    // GET /api/v1/tryons/:id
    if (req.method === "GET" && pathname.startsWith("/api/v1/tryons/")) {
      const id = decodeURIComponent(pathname.slice("/api/v1/tryons/".length));
      const record = this.tryons.get(id);
      if (!record) {
        sendJson(res, 404, { error: "Try-on not found.", code: "NOT_FOUND" });
        return;
      }
      if (record.status === "pending") {
        if (record.pollsRemaining > 0) {
          record.pollsRemaining -= 1;
        }
        if (record.pollsRemaining <= 0) {
          if (record.shouldFail) {
            record.status = "failed";
            if (!record.refunded) {
              this.credits += 1;
              record.refunded = true;
            }
          } else {
            record.status = "success";
            record.resultUrl = `${this.origin}/i/${record.resultToken}.png`;
          }
        }
      }
      sendJson(res, 200, this.#publicTryOn(record));
      return;
    }

    sendJson(res, 404, { error: `Unknown route: ${req.method} ${pathname}`, code: "NOT_FOUND" });
  }
}
