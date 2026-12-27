/**
 * Deterministic Anthropometric Fit-Confidence, Inclusive Sizing (XS-4XL)
 * and Return-Risk Reduction Engine.
 */

import { BASE_SIZE_CHART, SIZES, getGarmentById } from "./catalog.mjs";

const FIT_PREF_OFFSET_CM = {
  tailored: -2.0,
  regular: 0.0,
  relaxed: 3.0,
};

const CO2_KG_PER_AVOIDED_RETURN = 4.6; // Industry reverse-logistics estimate per apparel return
const REVERSE_LOGISTICS_COST_USD = 18.5; // Shipping + inspection + restocking cost per return

function classifyZoneDelta(effectiveDeltaCm, desiredEaseCm) {
  const diff = effectiveDeltaCm - desiredEaseCm;
  if (diff < -4.5) return { status: "tight", penalty: Math.min(45, Math.abs(diff + 4.5) * 6 + 18) };
  if (diff < -1.5) return { status: "snug", penalty: Math.abs(diff + 1.5) * 4 + 4 };
  if (diff <= 3.5) return { status: "ideal", penalty: Math.abs(diff) * 0.9 };
  if (diff <= 8.0) return { status: "relaxed", penalty: (diff - 3.5) * 2.2 };
  return { status: "loose", penalty: Math.min(35, (diff - 8.0) * 3.5 + 10) };
}

function activeZonesForCategory(category) {
  if (category === "bottom") return ["waist", "hip"];
  if (category === "dress") return ["chest", "waist", "hip", "shoulder"];
  return ["shoulder", "chest", "waist", "hip"];
}

export function analyzeFit({ profile, garmentId, garment: garmentObj }) {
  const garment = garmentObj || getGarmentById(garmentId);
  if (!garment) {
    throw new Error(`Unknown garmentId: ${garmentId}`);
  }

  const heightCm = Number(profile?.heightCm ?? 170);
  const chestCm = Number(profile?.chestCm ?? 96);
  const waistCm = Number(profile?.waistCm ?? 78);
  const hipCm = Number(profile?.hipCm ?? 102);
  const shoulderCm = Number(profile?.shoulderCm ?? 43);
  const fitPreference = FIT_PREF_OFFSET_CM[profile?.fitPreference] !== undefined
    ? profile.fitPreference
    : "regular";
  const adaptiveNeeds = Array.isArray(profile?.adaptiveNeeds) ? profile.adaptiveNeeds : [];

  const heightVariant =
    heightCm < 161 ? "Petite" : heightCm > 180 ? "Tall" : "Standard";
  const prefOffset = FIT_PREF_OFFSET_CM[fitPreference];
  const zones = activeZonesForCategory(garment.category);
  const stretchFactor = (garment.stretchPct || 0) / 100;

  const userMeasurements = {
    chest: chestCm,
    waist: waistCm,
    hip: hipCm,
    shoulder: shoulderCm,
  };

  const sizeEvaluations = SIZES.map((size) => {
    const base = BASE_SIZE_CHART[size];
    let totalPenalty = 0;
    const zoneBreakdown = {};

    for (const z of zones) {
      const garmentEase = garment.easeCm?.[z] ?? 4;
      const finishedGarmentMeasure = base[z] + garmentEase;
      const rawEase = finishedGarmentMeasure - userMeasurements[z];
      // Stretch provides extra comfort when rawEase is negative/snug
      const stretchAllowance = rawEase < garmentEase ? base[z] * stretchFactor * 0.45 : 0;
      const effectiveEase = rawEase + stretchAllowance;
      const targetEase = Math.max(0.5, garmentEase + prefOffset);
      const { status, penalty } = classifyZoneDelta(effectiveEase, targetEase);

      // Weight shoulder & chest higher for tops/outerwear, waist & hip higher for bottoms
      const weight =
        garment.category === "bottom"
          ? z === "waist" ? 1.4 : 1.2
          : z === "chest" || z === "shoulder" ? 1.3 : 0.8;

      totalPenalty += penalty * weight;
      zoneBreakdown[z] = {
        userCm: Number(userMeasurements[z].toFixed(1)),
        garmentFinishedCm: Number(finishedGarmentMeasure.toFixed(1)),
        rawEaseCm: Number(rawEase.toFixed(1)),
        stretchAllowanceCm: Number(stretchAllowance.toFixed(1)),
        status,
      };
    }

    const confidence = Math.max(25, Math.min(99, Math.round(100 - totalPenalty)));
    return {
      size,
      confidence,
      totalPenalty: Number(totalPenalty.toFixed(2)),
      zoneBreakdown,
    };
  });

  sizeEvaluations.sort((a, b) => b.confidence - a.confidence || a.totalPenalty - b.totalPenalty);
  const best = sizeEvaluations[0];
  const alternate = sizeEvaluations[1];

  // Adaptive feature match
  const matchedAdaptive = adaptiveNeeds.filter((need) =>
    (garment.adaptiveFeatures || []).includes(need)
  );
  const adaptiveScore =
    adaptiveNeeds.length === 0
      ? 100
      : Math.round((matchedAdaptive.length / adaptiveNeeds.length) * 100);

  // Return-risk reduction model: combining Clothsy visual drape preview + deterministic fit confidence
  const baselineReturnRiskPct = garment.sustainability?.baselineReturnRatePct ?? 28;
  const visualTryOnFactor = 0.28; // industry VTO reduction component
  const fitPrecisionFactor = (best.confidence / 100) * 0.24; // anthropometric sizing precision component
  const reductionFraction = Math.min(0.48, visualTryOnFactor + fitPrecisionFactor);
  const postFitProofReturnRiskPct = Number(
    (baselineReturnRiskPct * (1 - reductionFraction)).toFixed(1)
  );
  const returnReductionPct = Number(
    (baselineReturnRiskPct - postFitProofReturnRiskPct).toFixed(1)
  );
  const expectedSavingsPerOrderUsd = Number(
    ((returnReductionPct / 100) * REVERSE_LOGISTICS_COST_USD).toFixed(2)
  );
  const expectedCo2SavedPerOrderKg = Number(
    ((returnReductionPct / 100) * CO2_KG_PER_AVOIDED_RETURN).toFixed(2)
  );

  // Guidance sentence
  const tightZones = Object.entries(best.zoneBreakdown)
    .filter(([, z]) => z.status === "tight" || z.status === "snug")
    .map(([k]) => k);
  const looseZones = Object.entries(best.zoneBreakdown)
    .filter(([, z]) => z.status === "loose" || z.status === "relaxed")
    .map(([k]) => k);

  let guidance = `${best.size} (${heightVariant}) is your strongest match at ${best.confidence}% confidence.`;
  if (tightZones.length > 0) {
    guidance += ` Slightly snug at ${tightZones.join(", ")} — consider ${alternate.size} if layering over thicker knits.`;
  } else if (looseZones.length > 0) {
    guidance += ` Intentional ease at ${looseZones.join(", ")} matches ${garment.silhouette} drape; size down to ${alternate.size} for a sharper silhouette.`;
  } else {
    guidance += ` All active fit zones sit in the ideal drape window for ${garment.fabric}.`;
  }

  return {
    garmentId: garment.id,
    garmentName: garment.name,
    category: garment.category,
    recommendedSize: best.size,
    heightVariant,
    confidenceScore: best.confidence,
    alternateSize: alternate.size,
    alternateConfidenceScore: alternate.confidence,
    zoneAnalysis: best.zoneBreakdown,
    allSizesRanked: sizeEvaluations.map(({ size, confidence }) => ({ size, confidence })),
    adaptiveCompatibility: {
      requestedNeeds: adaptiveNeeds,
      matchedFeatures: matchedAdaptive,
      garmentAdaptiveFeatures: garment.adaptiveFeatures || [],
      score: adaptiveScore,
    },
    returnRiskModel: {
      baselineReturnRiskPct,
      postFitProofReturnRiskPct,
      returnReductionPct,
      expectedMerchantSavingsPerOrderUsd: expectedSavingsPerOrderUsd,
      expectedCo2SavedPerOrderKg,
    },
    guidance,
  };
}
