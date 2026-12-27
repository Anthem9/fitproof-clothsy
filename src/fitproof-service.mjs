/**
 * FitProof Commerce Orchestration Service.
 *
 * Wraps the official `clothsy-ai@0.1.1` TypeScript SDK with production e-commerce guardrails:
 *  1. Cryptographic Shopper Consent Ledger (refuses unconsented uploads or try-ons)
 *  2. Pre-upload EXIF/PII Privacy Stripper (removes GPS/camera metadata before Clothsy sees bytes)
 *  3. Credit-Saving Look Deduplication Cache (re-viewing/sharing a look costs 0 extra credits)
 *  4. Multi-Garment Layering Chain (base garment -> outerwear chained via Clothsy result image)
 *  5. Post-render IPTC/XMP AI Content Label Audit (`compositeWithTrainedAlgorithmicMedia`)
 *  6. Pre-flight Credit Guardrail (`clothsy.account.credits()`) & Merchant ROI Telemetry
 */

import crypto from "node:crypto";
import {
  Clothsy,
  DEFAULT_BASE_URL,
  friendlyMessage,
} from "clothsy-ai";
import { getGarmentById } from "./catalog.mjs";
import {
  renderLocalTryOnCompositePng,
  stripPrivacyMetadata,
  validateClothsyUploadImage,
  verifyAiContentLabel,
} from "./image-codec.mjs";
import { analyzeFit } from "./fit-engine.mjs";
import { planCapsuleWardrobe } from "./capsule-engine.mjs";

export class FitProofService {
  constructor({
    apiKey,
    baseUrl = DEFAULT_BASE_URL,
    mode = "live",
    lowCreditWarningThreshold = 5,
    pollIntervalMs = 50,
    timeoutMs = 60_000,
    maxRetries = 2,
  } = {}) {
    this.mode = mode;
    this.baseUrl = baseUrl;
    this.lowCreditWarningThreshold = lowCreditWarningThreshold;
    this.pollIntervalMs = pollIntervalMs;

    // Official clothsy-ai@0.1.1 SDK instance (server-side only)
    this.clothsy = new Clothsy({
      apiKey,
      baseUrl,
      timeoutMs,
      maxRetries,
    });

    // Ephemeral 24h ledgers (zero persistent biometric PII)
    this.consents = new Map(); // consentToken -> { shopperAlias, grantedAt, expiresAt, policyVersion, receiptHash }
    this.personUploads = new Map(); // imageId -> { imageId, expiresAt, personSha256, consentToken, sanitizationAudit }
    this.garmentImageCache = new Map(); // garmentId -> { imageId, expiresAt }
    this.lookCache = new Map(); // cacheKey -> { tryOn, aiLabelAudit, fitReport, createdAt }
    this.tryonHistory = [];

    // Merchant ROI & credit telemetry
    this.metrics = {
      totalConsentReceipts: 0,
      totalUploadsSanitized: 0,
      totalExifBytesStripped: 0,
      totalTryOnRequests: 0,
      clothsyCreditsSpent: 0,
      creditsSavedViaDedupCache: 0,
      aiLabelsVerifiedPass: 0,
      aiLabelsVerifiedFail: 0,
      estimatedMerchantSavingsUsd: 0,
      estimatedCo2SavedKg: 0,
      latenciesMs: [],
    };
  }

  recordConsent({ shopperAlias = "anonymous-shopper", policyVersion = "fitproof-consent-v1.0" } = {}) {
    const grantedAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const consentToken = `cns_${crypto.randomBytes(12).toString("hex")}`;
    const receiptHash = crypto
      .createHash("sha256")
      .update(`${consentToken}|${shopperAlias}|${policyVersion}|${grantedAt}`)
      .digest("hex");

    const record = {
      consentToken,
      shopperAlias,
      policyVersion,
      grantedAt,
      expiresAt,
      receiptHash,
      retentionPolicy: "Ephemeral 24h Clothsy image TTL; EXIF stripped pre-upload; zero biometric storage.",
    };
    this.consents.set(consentToken, record);
    this.metrics.totalConsentReceipts += 1;
    return record;
  }

  assertValidConsent(consentToken) {
    if (!consentToken || !this.consents.has(consentToken)) {
      const err = new Error("Explicit shopper consent receipt is required before processing photos.");
      err.status = 403;
      err.code = "CONSENT_REQUIRED";
      throw err;
    }
    const rec = this.consents.get(consentToken);
    if (Date.now() > Date.parse(rec.expiresAt)) {
      const err = new Error("Shopper consent receipt has expired (24h limit). Please re-consent.");
      err.status = 403;
      err.code = "CONSENT_EXPIRED";
      throw err;
    }
    return rec;
  }

  async getAccountStatus() {
    const credits = await this.clothsy.account.credits();
    return {
      mode: this.mode,
      baseUrl: this.baseUrl,
      credits,
      lowCreditWarning: credits <= this.lowCreditWarningThreshold,
      lowCreditThreshold: this.lowCreditWarningThreshold,
      storefrontButtonEnabled: credits > 0,
      checkedAt: new Date().toISOString(),
    };
  }

  /**
   * Validate, strip EXIF/PII metadata, and upload shopper photo via official clothsy.images.upload().
   * Costs 0 Clothsy credits; returned imageId is valid for 24 hours.
   */
  async uploadShopperPhoto({ buffer, filename = "shopper.png", consentToken }) {
    this.assertValidConsent(consentToken);

    const validation = validateClothsyUploadImage(buffer);
    if (!validation.valid) {
      const err = new Error(validation.error);
      err.status = validation.code === "IMAGE_TOO_LARGE" ? 413 : 400;
      err.code = validation.code;
      throw err;
    }

    const sanitized = stripPrivacyMetadata(buffer);
    const uploaded = await this.clothsy.images.upload(sanitized.buffer, {
      filename,
      contentType: sanitized.mimeType,
    });

    const record = {
      imageId: uploaded.id,
      expiresAt: uploaded.expiresAt,
      personSha256: sanitized.sha256After,
      consentToken,
      sanitizationAudit: {
        mimeType: sanitized.mimeType,
        bytesBefore: sanitized.bytesBefore,
        bytesAfter: sanitized.bytesAfter,
        bytesStripped: sanitized.bytesStripped,
        segmentsRemoved: sanitized.segmentsRemoved,
        sha256Before: sanitized.sha256Before,
        sha256After: sanitized.sha256After,
        piiMetadataRemaining: sanitized.piiMetadataRemaining,
      },
    };
    this.personUploads.set(uploaded.id, record);
    this.metrics.totalUploadsSanitized += 1;
    this.metrics.totalExifBytesStripped += sanitized.bytesStripped;
    return record;
  }

  async #ensureGarmentSource(garment, garmentImageUrl) {
    if (garmentImageUrl && garmentImageUrl.startsWith("https://")) {
      return { url: garmentImageUrl };
    }
    const cached = this.garmentImageCache.get(garment.id);
    if (cached && Date.now() < Date.parse(cached.expiresAt) - 60_000) {
      return { imageId: cached.imageId };
    }
    // Render crisp studio product flat-lay PNG and upload to Clothsy (0 credits, 24h TTL)
    const garmentPng = renderLocalTryOnCompositePng({
      garmentColorHex: garment.colorHex,
      category: garment.category,
      garmentName: garment.name,
      width: 160,
      height: 220,
    });
    const uploaded = await this.clothsy.images.upload(garmentPng, {
      filename: `${garment.sku}.png`,
      contentType: "image/png",
    });
    this.garmentImageCache.set(garment.id, { imageId: uploaded.id, expiresAt: uploaded.expiresAt });
    return { imageId: uploaded.id };
  }

  async #auditResultImage(resultUrl) {
    try {
      const resp = await fetch(resultUrl);
      if (!resp.ok) {
        return { verified: false, error: `HTTP ${resp.status} fetching resultUrl` };
      }
      const arr = new Uint8Array(await resp.arrayBuffer());
      const audit = verifyAiContentLabel(Buffer.from(arr));
      if (audit.compliant) {
        this.metrics.aiLabelsVerifiedPass += 1;
      } else {
        this.metrics.aiLabelsVerifiedFail += 1;
      }
      return {
        verified: true,
        bytes: arr.length,
        ...audit,
      };
    } catch (err) {
      this.metrics.aiLabelsVerifiedFail += 1;
      return { verified: false, error: err.message };
    }
  }

  /**
   * Run a consent-gated, deduplicated, fit-analyzed virtual try-on via official `clothsy-ai` SDK.
   */
  async runTryOn({
    consentToken,
    personImageId,
    personImageUrl,
    garmentId,
    garmentImageUrl,
    profile,
    asyncPoll = false,
    idempotencyKey,
    layerColorOverrideHex = null,
    forceTitle = null,
  }) {
    const t0 = Date.now();
    this.assertValidConsent(consentToken);

    const garment = getGarmentById(garmentId);
    if (!garment) {
      const err = new Error(`Garment not found in catalog: ${garmentId}`);
      err.status = 404;
      err.code = "GARMENT_NOT_FOUND";
      throw err;
    }

    if (!personImageId && !personImageUrl) {
      const err = new Error("Provide either personImageId (from /api/uploads/person) or personImageUrl.");
      err.status = 400;
      err.code = "INVALID_REQUEST";
      throw err;
    }

    const fitReport = analyzeFit({ profile, garment });
    const personKey =
      (personImageId && this.personUploads.get(personImageId)?.personSha256) ||
      personImageId ||
      personImageUrl;
    const cacheKey = `${personKey}|${garment.id}|${layerColorOverrideHex || "single"}`;

    this.metrics.totalTryOnRequests += 1;

    // Credit-saving look cache check (0 credits consumed!)
    if (!forceTitle && this.lookCache.has(cacheKey)) {
      const cached = this.lookCache.get(cacheKey);
      this.metrics.creditsSavedViaDedupCache += 1;
      return {
        ...cached,
        cacheHit: true,
        creditsUsedThisCall: 0,
        latencyMs: Date.now() - t0,
        fitReport,
      };
    }

    // Pre-flight credit guardrail (0 credits)
    const creditsBefore = await this.clothsy.account.credits();
    if (creditsBefore <= 0) {
      const err = new Error("Storefront try-on temporarily paused: Clothsy account has 0 credits left.");
      err.status = 402;
      err.code = "INSUFFICIENT_CREDITS";
      throw err;
    }

    const personSource = personImageId ? { imageId: personImageId } : { url: personImageUrl };
    const garmentSource = await this.#ensureGarmentSource(garment, garmentImageUrl);
    const derivedKey =
      idempotencyKey ||
      `fp_${crypto.createHash("sha256").update(`${cacheKey}|${consentToken}`).digest("hex").slice(0, 32)}`;

    const title =
      forceTitle ||
      `${garment.sku} ${garment.name}${layerColorOverrideHex ? ` layer:${layerColorOverrideHex}` : ""}`.slice(0, 120);

    let completed;
    const statusTrace = [];

    if (asyncPoll) {
      const created = await this.clothsy.tryons.create({
        person: personSource,
        garment: garmentSource,
        title,
        consent: true,
        idempotencyKey: derivedKey,
      });
      statusTrace.push({ phase: "created", status: created.status, id: created.id });
      completed = await this.clothsy.tryons.waitFor(created.id, {
        intervalMs: this.pollIntervalMs,
        timeoutMs: 60_000,
        onStatus: (s) => statusTrace.push({ phase: "poll", status: s.status }),
      });
    } else {
      completed = await this.clothsy.tryons.run(
        {
          person: personSource,
          garment: garmentSource,
          title,
          consent: true,
          idempotencyKey: derivedKey,
        },
        {
          intervalMs: this.pollIntervalMs,
          timeoutMs: 90_000,
          onStatus: (s) => statusTrace.push({ phase: "sync", status: s.status }),
        }
      );
    }

    const creditsAfter = await this.clothsy.account.credits();
    const creditsSpent = Math.max(0, creditsBefore - creditsAfter);
    const aiLabelAudit = await this.#auditResultImage(completed.resultUrl);
    const latencyMs = Date.now() - t0;

    this.metrics.clothsyCreditsSpent += creditsSpent;
    this.metrics.latenciesMs.push(latencyMs);
    this.metrics.estimatedMerchantSavingsUsd = Number(
      (
        this.metrics.estimatedMerchantSavingsUsd +
        fitReport.returnRiskModel.expectedMerchantSavingsPerOrderUsd
      ).toFixed(2)
    );
    this.metrics.estimatedCo2SavedKg = Number(
      (
        this.metrics.estimatedCo2SavedKg +
        fitReport.returnRiskModel.expectedCo2SavedPerOrderKg
      ).toFixed(2)
    );

    const outcome = {
      tryOnId: completed.id,
      status: completed.status,
      resultUrl: completed.resultUrl,
      garment: {
        id: garment.id,
        sku: garment.sku,
        name: garment.name,
        category: garment.category,
        colorName: garment.colorName,
        colorHex: garment.colorHex,
        priceUsd: garment.priceUsd,
      },
      cacheHit: false,
      creditsUsedThisCall: creditsSpent,
      creditsRemaining: creditsAfter,
      idempotencyKey: derivedKey,
      statusTrace,
      aiLabelAudit,
      fitReport,
      latencyMs,
      createdAt: new Date().toISOString(),
    };

    this.lookCache.set(cacheKey, outcome);
    this.tryonHistory.unshift({
      tryOnId: outcome.tryOnId,
      garmentId: garment.id,
      garmentName: garment.name,
      recommendedSize: fitReport.recommendedSize,
      confidenceScore: fitReport.confidenceScore,
      aiLabelCompliant: Boolean(aiLabelAudit.compliant),
      creditsUsed: creditsSpent,
      createdAt: outcome.createdAt,
    });
    if (this.tryonHistory.length > 50) this.tryonHistory.pop();

    return outcome;
  }

  /**
   * Multi-Garment Layering Chain (e.g. Base Top + Outerwear):
   * Step 1 renders shopper + baseGarment; Step 2 chains Step 1's rendered image + outerGarment!
   */
  async runLayeredTryOnChain({ consentToken, personImageId, baseGarmentId, outerGarmentId, profile }) {
    this.assertValidConsent(consentToken);
    const outerGarment = getGarmentById(outerGarmentId);
    if (!outerGarment) {
      const err = new Error(`Outer garment not found: ${outerGarmentId}`);
      err.status = 404;
      err.code = "GARMENT_NOT_FOUND";
      throw err;
    }

    const step1 = await this.runTryOn({
      consentToken,
      personImageId,
      garmentId: baseGarmentId,
      profile,
    });

    // Feed Step 1 output into Step 2 (HTTPS direct URL in live mode, or 0-credit upload in local loopback mode)
    let step2PersonArgs;
    if (step1.resultUrl.startsWith("https://")) {
      step2PersonArgs = { personImageUrl: step1.resultUrl };
    } else {
      const resp = await fetch(step1.resultUrl);
      const step1Buf = Buffer.from(await resp.arrayBuffer());
      const reUploaded = await this.clothsy.images.upload(step1Buf, {
        filename: `layer-step1-${step1.tryOnId}.png`,
        contentType: "image/png",
      });
      step2PersonArgs = { personImageId: reUploaded.id };
    }

    const step2 = await this.runTryOn({
      consentToken,
      ...step2PersonArgs,
      garmentId: outerGarmentId,
      profile,
      layerColorOverrideHex: outerGarment.colorHex,
    });

    return {
      chainType: "two-layer-outfit",
      totalCreditsUsed: step1.creditsUsedThisCall + step2.creditsUsedThisCall,
      steps: [
        { layer: 1, role: "base", ...step1 },
        { layer: 2, role: "outerwear", ...step2 },
      ],
      finalResultUrl: step2.resultUrl,
      finalAiLabelCompliant: Boolean(step2.aiLabelAudit?.compliant),
    };
  }

  getCapsulePlan(params) {
    return planCapsuleWardrobe(params);
  }

  async getAnalyticsSummary() {
    const account = await this.getAccountStatus();
    const avgLatencyMs = this.metrics.latenciesMs.length
      ? Math.round(
          this.metrics.latenciesMs.reduce((a, b) => a + b, 0) / this.metrics.latenciesMs.length
        )
      : 0;
    const totalCalls = this.metrics.clothsyCreditsSpent + this.metrics.creditsSavedViaDedupCache;
    const cacheEfficiencyPct = totalCalls
      ? Math.round((this.metrics.creditsSavedViaDedupCache / totalCalls) * 100)
      : 0;

    return {
      account,
      metrics: {
        ...this.metrics,
        avgLatencyMs,
        cacheEfficiencyPct,
      },
      recentTryOns: this.tryonHistory.slice(0, 10),
    };
  }

  formatFriendlyError(err) {
    return {
      error: friendlyMessage(err),
      code: err?.code || "INTERNAL_ERROR",
      status: err?.status || 500,
    };
  }
}
