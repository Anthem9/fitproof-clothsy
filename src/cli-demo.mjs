/**
 * FitProof End-to-End CLI Demonstration.
 * Exercises the real `clothsy-ai@0.1.1` SDK across all 3 HackTheFashion Global'26 tracks.
 */

import { createFitProofServer } from "./server.mjs";
import { generateStudioShopperPng } from "./image-codec.mjs";

async function main() {
  const app = await createFitProofServer({ port: 0 });
  try {
    console.log("=== FitProof x Clothsy AI (clothsy-ai@0.1.1) End-to-End Demo ===");
    console.log(`Server: ${app.url} | Mode: ${app.mode}`);

    // 1. Account pre-flight check (0 credits)
    const acct0 = await app.service.getAccountStatus();
    console.log(`\n[1] Pre-flight Account Check: ${acct0.credits} credits remaining (lowWarning=${acct0.lowCreditWarning})`);

    // 2. Cryptographic shopper consent receipt
    const consent = app.service.recordConsent({ shopperAlias: "demo-shopper-01" });
    console.log(`[2] Consent Receipt Issued: ${consent.consentToken} (sha256=${consent.receiptHash.slice(0, 16)}...)`);

    // 3. Privacy EXIF strip + 0-credit Clothsy image upload
    const rawShopperWithGps = generateStudioShopperPng({ injectFakeExif: true });
    const upload = await app.service.uploadShopperPhoto({
      buffer: rawShopperWithGps,
      filename: "shopper-with-gps.png",
      consentToken: consent.consentToken,
    });
    console.log(
      `[3] Privacy Sanitizer + Clothsy Upload: stripped ${upload.sanitizationAudit.bytesStripped} bytes ` +
      `(${upload.sanitizationAudit.segmentsRemoved.join(", ")}) -> imageId=${upload.imageId}`
    );

    // 4. Anthropometric Fit-Confidence + Virtual Try-On (async polling path)
    const profile = {
      heightCm: 172,
      chestCm: 98,
      waistCm: 80,
      hipCm: 104,
      shoulderCm: 44,
      fitPreference: "regular",
      adaptiveNeeds: ["magneticClosures", "flatSensorySeams"],
    };

    const tryon1 = await app.service.runTryOn({
      consentToken: consent.consentToken,
      personImageId: upload.imageId,
      garmentId: "grm-linen-shirt-cobalt",
      profile,
      asyncPoll: true,
    });
    console.log(
      `[4] Single Try-On (Async Poll): id=${tryon1.tryOnId} | size=${tryon1.fitReport.recommendedSize} ` +
      `(${tryon1.fitReport.confidenceScore}% conf) | returnRisk: ${tryon1.fitReport.returnRiskModel.baselineReturnRiskPct}% -> ` +
      `${tryon1.fitReport.returnRiskModel.postFitProofReturnRiskPct}% | creditsUsed=${tryon1.creditsUsedThisCall}`
    );
    console.log(
      `    IPTC AI-Label Audit: compliant=${tryon1.aiLabelAudit.compliant} ` +
      `(DigitalSourceType=${tryon1.aiLabelAudit.fields.digitalSourceType}, Creator=${tryon1.aiLabelAudit.fields.creatorToolCredit})`
    );

    // 5. Repeat same look -> Deduplication cache saves 1 credit!
    const tryonCached = await app.service.runTryOn({
      consentToken: consent.consentToken,
      personImageId: upload.imageId,
      garmentId: "grm-linen-shirt-cobalt",
      profile,
    });
    console.log(
      `[5] Dedup Cache Replay: cacheHit=${tryonCached.cacheHit} | creditsUsed=${tryonCached.creditsUsedThisCall}`
    );

    // 6. Multi-Garment Layering Chain (Base Linen Shirt + Tailored Blazer)
    const chain = await app.service.runLayeredTryOnChain({
      consentToken: consent.consentToken,
      personImageId: upload.imageId,
      baseGarmentId: "grm-linen-shirt-cobalt",
      outerGarmentId: "grm-blazer-slate",
      profile,
    });
    console.log(
      `[6] 2-Layer Outfit Chain: totalCreditsUsed=${chain.totalCreditsUsed} ` +
      `(Step 1 cached=${chain.steps[0].cacheHit}, Step 2 new=${!chain.steps[1].cacheHit}) | finalAiLabelCompliant=${chain.finalAiLabelCompliant}`
    );

    // 7. Capsule Wardrobe Planner (Track 2)
    const capsule = app.service.getCapsulePlan({
      occasion: "workwear",
      budgetUsd: 650,
      adaptiveOnly: true,
      ownedGarmentIds: ["grm-linen-shirt-cobalt"],
    });
    console.log(
      `[7] Adaptive Capsule Plan: ${capsule.summary.pieceCount} pieces -> ${capsule.summary.totalOutfitPermutations} outfits | ` +
      `avgHarmony=${capsule.summary.avgColorHarmonyScore}/100 | costPerWear30d=$${capsule.summary.costPerWear30DaysUsd} | ` +
      `creditsSaved=${capsule.creditOptimizationPlan.creditsSaved}`
    );

    // 8. Merchant ROI Analytics
    const analytics = await app.service.getAnalyticsSummary();
    console.log(
      `[8] ROI Telemetry: creditsRemaining=${analytics.account.credits}, spent=${analytics.metrics.clothsyCreditsSpent}, ` +
      `savedViaCache=${analytics.metrics.creditsSavedViaDedupCache} (${analytics.metrics.cacheEfficiencyPct}%), ` +
      `merchantSavings=$${analytics.metrics.estimatedMerchantSavingsUsd}, co2Saved=${analytics.metrics.estimatedCo2SavedKg}kg`
    );
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
