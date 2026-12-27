import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CLOTHSY_IMAGE_BYTES,
  buildClothsyXmpPacket,
  detectImageFormat,
  encodeRgbaToPng,
  generateStudioShopperPng,
  renderLocalTryOnCompositePng,
  stripPrivacyMetadata,
  validateClothsyUploadImage,
  verifyAiContentLabel,
} from "../src/image-codec.mjs";

test("PNG encoder produces valid PNG signature and detects image/png", () => {
  const png = generateStudioShopperPng({ width: 40, height: 60 });
  assert.equal(detectImageFormat(png), "image/png");
  const validation = validateClothsyUploadImage(png);
  assert.equal(validation.valid, true);
  assert.equal(validation.mimeType, "image/png");
});

test("validateClothsyUploadImage rejects empty, non-image, and >4MB buffers", () => {
  assert.equal(validateClothsyUploadImage(Buffer.alloc(0)).code, "UNSUPPORTED_IMAGE");
  assert.equal(validateClothsyUploadImage(Buffer.from("not-an-image-bytes-here")).code, "UNSUPPORTED_IMAGE");
  const fakeTooLarge = Buffer.alloc(MAX_CLOTHSY_IMAGE_BYTES + 16);
  fakeTooLarge[0] = 0xff; fakeTooLarge[1] = 0xd8; fakeTooLarge[2] = 0xff;
  assert.equal(validateClothsyUploadImage(fakeTooLarge).code, "IMAGE_TOO_LARGE");
});

test("stripPrivacyMetadata removes synthetic GPS tEXt chunk from PNG", () => {
  const pngWithGps = generateStudioShopperPng({ width: 48, height: 72, injectFakeExif: true });
  assert.ok(pngWithGps.toString("latin1").includes("CameraGPS"));
  const res = stripPrivacyMetadata(pngWithGps);
  assert.equal(res.mimeType, "image/png");
  assert.ok(res.bytesStripped > 0);
  assert.deepEqual(res.segmentsRemoved, ["tEXt"]);
  assert.equal(res.piiMetadataRemaining, false);
  assert.equal(res.buffer.toString("latin1").includes("CameraGPS"), false);
  assert.equal(detectImageFormat(res.buffer), "image/png");
  assert.notEqual(res.sha256Before, res.sha256After);
});

test("stripPrivacyMetadata strips APP1 EXIF & COM segments from JPEG while preserving SOI/SOS/EOI", () => {
  const soi = Buffer.from([0xff, 0xd8]);
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46]); // JFIF
  const exifPayload = Buffer.from("Exif\0\0GPS_LAT_37.7749_IPHONE16", "latin1");
  const app1Len = Buffer.alloc(2);
  app1Len.writeUInt16BE(exifPayload.length + 2, 0);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), app1Len, exifPayload]);
  const comPayload = Buffer.from("SecretComment", "latin1");
  const comLen = Buffer.alloc(2);
  comLen.writeUInt16BE(comPayload.length + 2, 0);
  const com = Buffer.concat([Buffer.from([0xff, 0xfe]), comLen, comPayload]);
  const sosAndEoi = Buffer.from([0xff, 0xda, 0x00, 0x04, 0x11, 0x22, 0xff, 0xd9]);

  const jpeg = Buffer.concat([soi, app0, app1, com, sosAndEoi]);
  assert.equal(detectImageFormat(jpeg), "image/jpeg");

  const stripped = stripPrivacyMetadata(jpeg);
  assert.equal(stripped.mimeType, "image/jpeg");
  assert.deepEqual(stripped.segmentsRemoved, ["APP1/EXIF", "COM"]);
  assert.equal(stripped.bytesStripped, app1.length + com.length);
  assert.equal(stripped.buffer.toString("latin1").includes("GPS_LAT"), false);
  assert.equal(stripped.buffer.toString("latin1").includes("SecretComment"), false);
  assert.equal(detectImageFormat(stripped.buffer), "image/jpeg");
});

test("renderLocalTryOnCompositePng embeds compliant Clothsy IPTC/XMP AI content label", () => {
  const png = renderLocalTryOnCompositePng({
    garmentColorHex: "#2B5B84",
    category: "top",
    garmentName: "MagSnap Structured Linen Shirt",
    width: 64,
    height: 96,
  });
  const audit = verifyAiContentLabel(png);
  assert.equal(audit.hasXmpBlock, true);
  assert.equal(audit.compliant, true);
  assert.equal(audit.fields.digitalSourceType, "compositeWithTrainedAlgorithmicMedia");
  assert.equal(audit.fields.descriptionPresent, true);
  assert.equal(audit.fields.creatorToolCredit, "Clothsy AI");
  assert.equal(audit.fields.shopperPiiClean, true);
});

test("verifyAiContentLabel flags unlabeled PNG and leaked shopper PII XMP as non-compliant", () => {
  const plainPng = generateStudioShopperPng({ width: 32, height: 32 });
  const plainAudit = verifyAiContentLabel(plainPng);
  assert.equal(plainAudit.hasXmpBlock, false);
  assert.equal(plainAudit.compliant, false);

  const leakyXmp = buildClothsyXmpPacket({ garmentLabel: "Test" }).replace(
    "</rdf:Description>",
    "<exif:GPSLatitude>37.7749</exif:GPSLatitude></rdf:Description>"
  );
  const leakyPng = encodeRgbaToPng(8, 8, Buffer.alloc(8 * 8 * 4, 200), { xmpXml: leakyXmp });
  const leakyAudit = verifyAiContentLabel(leakyPng);
  assert.equal(leakyAudit.hasXmpBlock, true);
  assert.equal(leakyAudit.fields.shopperPiiClean, false);
  assert.equal(leakyAudit.compliant, false);
});
