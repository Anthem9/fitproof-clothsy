import test from "node:test";
import assert from "node:assert/strict";
import { GARMENT_CATALOG, listCatalog } from "../src/catalog.mjs";
import { analyzeFit } from "../src/fit-engine.mjs";
import { colorHarmonyScore, planCapsuleWardrobe } from "../src/capsule-engine.mjs";

test("catalog provides 12 inclusive XS-4XL garments with adaptive & category filtering", () => {
  assert.equal(GARMENT_CATALOG.length, 12);
  for (const g of GARMENT_CATALOG) {
    assert.ok(g.inclusiveRange.includes("XS") && g.inclusiveRange.includes("4XL"));
  }
  const adaptive = listCatalog({ adaptiveOnly: true });
  assert.ok(adaptive.length >= 10);
  const outerwear = listCatalog({ category: "outerwear" });
  assert.equal(outerwear.length, 5);
});

test("analyzeFit recommends accurate sizes across XS, M, and 4XL inclusive body profiles", () => {
  const xsFit = analyzeFit({
    garmentId: "grm-merino-crew-oat",
    profile: { heightCm: 156, chestCm: 84, waistCm: 66, hipCm: 90, shoulderCm: 39, fitPreference: "regular" },
  });
  assert.equal(xsFit.recommendedSize, "XS");
  assert.equal(xsFit.heightVariant, "Petite");
  assert.ok(xsFit.confidenceScore >= 90);

  const mFit = analyzeFit({
    garmentId: "grm-linen-shirt-cobalt",
    profile: { heightCm: 173, chestCm: 96, waistCm: 78, hipCm: 102, shoulderCm: 43, fitPreference: "regular" },
  });
  assert.equal(mFit.recommendedSize, "M");
  assert.equal(mFit.heightVariant, "Standard");
  assert.ok(mFit.confidenceScore >= 90);

  const plusFit = analyzeFit({
    garmentId: "grm-blazer-slate",
    profile: { heightCm: 186, chestCm: 138, waistCm: 124, hipCm: 144, shoulderCm: 53, fitPreference: "regular" },
  });
  assert.equal(plusFit.recommendedSize, "4XL");
  assert.equal(plusFit.heightVariant, "Tall");
  assert.ok(plusFit.confidenceScore >= 90);
});

test("analyzeFit scores adaptive compatibility and models bounded return-risk & CO2 reduction", () => {
  const report = analyzeFit({
    garmentId: "grm-overshirt-olive",
    profile: {
      heightCm: 170,
      chestCm: 104,
      waistCm: 86,
      hipCm: 110,
      shoulderCm: 45,
      fitPreference: "relaxed",
      adaptiveNeeds: ["oneHandZipper", "magneticClosures", "seatedCut"],
    },
  });
  assert.equal(report.adaptiveCompatibility.score, 100);
  assert.equal(report.adaptiveCompatibility.matchedFeatures.length, 3);
  assert.ok(report.returnRiskModel.postFitProofReturnRiskPct < report.returnRiskModel.baselineReturnRiskPct);
  assert.ok(report.returnRiskModel.expectedCo2SavedPerOrderKg > 0);
  assert.ok(report.returnRiskModel.expectedMerchantSavingsPerOrderUsd > 0);
});

test("analyzeFit respects bottom-only zones for trousers and jeans", () => {
  const fit = analyzeFit({
    garmentId: "grm-trouser-ivory",
    profile: { heightCm: 168, chestCm: 110, waistCm: 78, hipCm: 102, shoulderCm: 46 },
  });
  assert.deepEqual(Object.keys(fit.zoneAnalysis).sort(), ["hip", "waist"]);
  assert.equal(fit.recommendedSize, "M");
});

test("capsule wardrobe planner maximizes harmony, honors owned pieces, and saves Clothsy credits", () => {
  const plan = planCapsuleWardrobe({
    occasion: "workwear",
    budgetUsd: 650,
    adaptiveOnly: true,
    ownedGarmentIds: ["grm-linen-shirt-cobalt"],
  });
  assert.ok(plan.summary.pieceCount >= 3);
  assert.ok(plan.summary.totalOutfitPermutations >= 4);
  assert.ok(plan.summary.avgColorHarmonyScore >= 80);
  assert.ok(plan.summary.netNewSpendUsd <= 650);
  assert.ok(plan.summary.ownedSavingsUsd >= 94);
  assert.ok(plan.creditOptimizationPlan.fitProofCachedCredits <= plan.creditOptimizationPlan.naiveClothsyCredits);

  // Neutral-anchor color harmony sanity check
  const neutral = GARMENT_CATALOG.find((g) => g.isNeutral);
  const chromatic = GARMENT_CATALOG.find((g) => !g.isNeutral);
  assert.equal(colorHarmonyScore(neutral, chromatic), 94);
});
