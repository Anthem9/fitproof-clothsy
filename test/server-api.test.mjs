/**
 * Full-Stack FitProof HTTP Server End-to-End API Tests.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createFitProofServer } from "../src/server.mjs";
import { generateStudioShopperPng } from "../src/image-codec.mjs";

async function jsonReq(baseUrl, path, { method = "GET", body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

test("FitProof full-stack REST API, consent gate, EXIF strip, try-on, layering chain, cache & widget", async () => {
  const app = await createFitProofServer({ port: 0, initialLocalCredits: 10 });
  try {
    // 1. Health & static workbench HTML
    const health = await jsonReq(app.url, "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.credits, 10);

    const htmlRes = await fetch(`${app.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes("FitProof"));
    assert.equal(/https?:\/\/(cdn\.|fonts\.googleapis|unpkg\.com|cdnjs\.)/i.test(html), false, "zero CDN links");

    // 2. Embeddable storefront widget script
    const widgetRes = await fetch(`${app.url}/api/widget.js`);
    assert.equal(widgetRes.status, 200);
    const widgetJs = await widgetRes.text();
    assert.ok(widgetJs.includes("FitProofWidget"));

    // 3. Catalog filter
    const cat = await jsonReq(app.url, "/api/catalog?category=outerwear");
    assert.equal(cat.status, 200);
    assert.equal(cat.data.count, 5);

    // 4. Consent enforcement: upload without consentToken rejected 403
    const unconsented = await jsonReq(app.url, "/api/uploads/person", {
      method: "POST",
      body: { useStudioSample: true },
    });
    assert.equal(unconsented.status, 403);
    assert.equal(unconsented.data.code, "CONSENT_REQUIRED");

    // 5. Issue cryptographic consent receipt
    const consent = await jsonReq(app.url, "/api/consent", {
      method: "POST",
      body: { accepted: true, shopperAlias: "e2e-shopper" },
    });
    assert.equal(consent.status, 201);
    assert.ok(consent.data.consentToken.startsWith("cns_"));
    assert.equal(consent.data.receiptHash.length, 64);

    // 6. Upload shopper photo with embedded GPS chunk -> verify stripped before Clothsy upload
    const rawPng = generateStudioShopperPng({ width: 60, height: 90, injectFakeExif: true });
    const upload = await jsonReq(app.url, "/api/uploads/person", {
      method: "POST",
      body: {
        consentToken: consent.data.consentToken,
        imageBase64: `data:image/png;base64,${rawPng.toString("base64")}`,
        filename: "shopper-gps.png",
      },
    });
    assert.equal(upload.status, 201);
    assert.ok(upload.data.imageId.startsWith("img_"));
    assert.ok(upload.data.sanitizationAudit.bytesStripped > 0);
    assert.deepEqual(upload.data.sanitizationAudit.segmentsRemoved, ["tEXt"]);

    const profile = {
      heightCm: 171,
      chestCm: 96,
      waistCm: 78,
      hipCm: 102,
      shoulderCm: 43,
      fitPreference: "regular",
      adaptiveNeeds: ["magneticClosures"],
    };

    // 7. First try-on consumes 1 credit and passes IPTC AI-label audit
    const t1 = await jsonReq(app.url, "/api/tryons", {
      method: "POST",
      body: {
        consentToken: consent.data.consentToken,
        personImageId: upload.data.imageId,
        garmentId: "grm-linen-shirt-cobalt",
        profile,
        asyncPoll: true,
      },
    });
    assert.equal(t1.status, 200);
    assert.equal(t1.data.cacheHit, false);
    assert.equal(t1.data.creditsUsedThisCall, 1);
    assert.equal(t1.data.creditsRemaining, 9);
    assert.equal(t1.data.fitReport.recommendedSize, "M");
    assert.equal(t1.data.aiLabelAudit.compliant, true);

    // 8. Repeat same look hits dedup cache -> 0 credits consumed!
    const t1Replay = await jsonReq(app.url, "/api/tryons", {
      method: "POST",
      body: {
        consentToken: consent.data.consentToken,
        personImageId: upload.data.imageId,
        garmentId: "grm-linen-shirt-cobalt",
        profile,
      },
    });
    assert.equal(t1Replay.status, 200);
    assert.equal(t1Replay.data.cacheHit, true);
    assert.equal(t1Replay.data.creditsUsedThisCall, 0);

    // 9. 2-layer outfit chain reuses cached base (0 cr) + renders outer (1 cr) = 1 total credit!
    const chain = await jsonReq(app.url, "/api/tryons/chain", {
      method: "POST",
      body: {
        consentToken: consent.data.consentToken,
        personImageId: upload.data.imageId,
        baseGarmentId: "grm-linen-shirt-cobalt",
        outerGarmentId: "grm-blazer-slate",
        profile,
      },
    });
    assert.equal(chain.status, 200);
    assert.equal(chain.data.steps.length, 2);
    assert.equal(chain.data.steps[0].cacheHit, true);
    assert.equal(chain.data.steps[1].cacheHit, false);
    assert.equal(chain.data.totalCreditsUsed, 1);
    assert.equal(chain.data.finalAiLabelCompliant, true);

    // 10. Capsule wardrobe endpoint
    const cap = await jsonReq(app.url, "/api/wardrobe/capsule", {
      method: "POST",
      body: { occasion: "workwear", budgetUsd: 600, ownedGarmentIds: ["grm-linen-shirt-cobalt"] },
    });
    assert.equal(cap.status, 200);
    assert.ok(cap.data.summary.totalOutfitPermutations >= 4);

    // 11. Analytics ROI telemetry
    const roi = await jsonReq(app.url, "/api/analytics/roi");
    assert.equal(roi.status, 200);
    assert.equal(roi.data.account.credits, 8);
    assert.equal(roi.data.metrics.clothsyCreditsSpent, 2);
    assert.equal(roi.data.metrics.creditsSavedViaDedupCache, 2);
    assert.equal(roi.data.metrics.cacheEfficiencyPct, 50);
    assert.equal(roi.data.metrics.aiLabelsVerifiedPass, 2);
    assert.ok(roi.data.metrics.estimatedMerchantSavingsUsd > 0);
  } finally {
    await app.close();
  }
});

test("FitProof API handles low-credit alerts, garment preview PNGs, bad garment IDs, and rejected consent cleanly", async () => {
  const app = await createFitProofServer({ port: 0, initialLocalCredits: 2 });
  try {
    // Low-credit warning triggers when credits <= 5
    const acct = await jsonReq(app.url, "/api/account");
    assert.equal(acct.status, 200);
    assert.equal(acct.data.lowCreditWarning, true);
    assert.equal(acct.data.storefrontButtonEnabled, true);

    // Garment preview endpoint returns real PNG with IPTC AI label
    const prev = await fetch(`${app.url}/api/garment-preview/grm-dress-emerald.png`);
    assert.equal(prev.status, 200);
    assert.equal(prev.headers.get("content-type"), "image/png");
    const buf = Buffer.from(await prev.arrayBuffer());
    assert.equal(buf[0], 137);
    assert.equal(buf[1], 80);

    // Consent refused if accepted !== true
    const badConsent = await jsonReq(app.url, "/api/consent", {
      method: "POST",
      body: { accepted: false },
    });
    assert.equal(badConsent.status, 403);
    assert.equal(badConsent.data.code, "CONSENT_REQUIRED");

    // Unknown garment returns 404
    const consent = await jsonReq(app.url, "/api/consent", {
      method: "POST",
      body: { accepted: true },
    });
    const up = await jsonReq(app.url, "/api/uploads/person", {
      method: "POST",
      body: { consentToken: consent.data.consentToken, useStudioSample: true },
    });
    const badGarment = await jsonReq(app.url, "/api/tryons", {
      method: "POST",
      body: {
        consentToken: consent.data.consentToken,
        personImageId: up.data.imageId,
        garmentId: "grm-nonexistent-999",
      },
    });
    assert.equal(badGarment.status, 404);
    assert.equal(badGarment.data.code, "GARMENT_NOT_FOUND");

    // Unsupported upload payload rejected 400
    const badUpload = await jsonReq(app.url, "/api/uploads/person", {
      method: "POST",
      body: {
        consentToken: consent.data.consentToken,
        imageBase64: Buffer.from("plain text not an image").toString("base64"),
      },
    });
    assert.equal(badUpload.status, 400);
    assert.equal(badUpload.data.code, "UNSUPPORTED_IMAGE");
  } finally {
    await app.close();
  }
});

test("FitProof enforces zero-credit pre-flight circuit breaker before hitting upstream Clothsy", async () => {
  const app = await createFitProofServer({ port: 0, initialLocalCredits: 0 });
  try {
    const acct = await jsonReq(app.url, "/api/account");
    assert.equal(acct.data.credits, 0);
    assert.equal(acct.data.storefrontButtonEnabled, false);

    const consent = await jsonReq(app.url, "/api/consent", { method: "POST", body: { accepted: true } });
    const up = await jsonReq(app.url, "/api/uploads/person", {
      method: "POST",
      body: { consentToken: consent.data.consentToken, useStudioSample: true },
    });
    assert.equal(up.status, 201, "0-credit photo upload still succeeds");

    const blocked = await jsonReq(app.url, "/api/tryons", {
      method: "POST",
      body: {
        consentToken: consent.data.consentToken,
        personImageId: up.data.imageId,
        garmentId: "grm-merino-crew-oat",
      },
    });
    assert.equal(blocked.status, 402);
    assert.equal(blocked.data.code, "INSUFFICIENT_CREDITS");
  } finally {
    await app.close();
  }
});
