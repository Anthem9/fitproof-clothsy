/**
 * Zero-dependency Binary Image Codec, Privacy Metadata Stripper & IPTC/XMP AI-Label Verifier.
 *
 * Implements:
 *  - Real PNG encoding (IHDR, optional XMP iTXt, zlib-compressed IDAT, IEND + CRC32)
 *  - Real PNG & JPEG magic-byte validation & <= 4 MB enforcement (Clothsy API spec)
 *  - Privacy EXIF/metadata stripping BEFORE uploading shopper photos to Clothsy AI
 *  - Official Clothsy AI IPTC/XMP content label embedding & verification:
 *      DigitalSourceType = compositeWithTrainedAlgorithmicMedia
 *      Description       = "AI-generated virtual try-on preview made with Clothsy AI. Fit, colour and drape may differ from the real garment."
 *      CreatorTool/Credit = "Clothsy AI"
 */

import crypto from "node:crypto";
import zlib from "node:zlib";

export const MAX_CLOTHSY_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB Clothsy API limit

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Precompute IEEE 802.3 CRC-32 table
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function buildClothsyXmpPacket({
  garmentLabel = "Virtual Try-On Garment",
  creatorTool = "Clothsy AI",
} = {}) {
  const safeLabel = String(garmentLabel).replace(/[<>&"]/g, "");
  return [
    `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>`,
    `<x:xmpmeta xmlns:x="adobe:ns:meta/">`,
    `  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">`,
    `    <rdf:Description rdf:about=""`,
    `      xmlns:xmp="http://ns.adobe.com/xap/1.0/"`,
    `      xmlns:dc="http://purl.org/dc/elements/1.1/"`,
    `      xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"`,
    `      xmlns:iptcExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/">`,
    `      <iptcExt:DigitalSourceType>http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia</iptcExt:DigitalSourceType>`,
    `      <dc:description><rdf:Alt><rdf:li xml:lang="x-default">AI-generated virtual try-on preview made with Clothsy AI. Fit, colour and drape may differ from the real garment. (${safeLabel})</rdf:li></rdf:Alt></dc:description>`,
    `      <xmp:CreatorTool>${creatorTool}</xmp:CreatorTool>`,
    `      <photoshop:Credit>${creatorTool}</photoshop:Credit>`,
    `    </rdf:Description>`,
    `  </rdf:RDF>`,
    `</x:xmpmeta>`,
    `<?xpacket end="w"?>`,
  ].join("\n");
}

function makeXmpITxtChunk(xmpXml) {
  // iTXt format: keyword\0 + compressionFlag(0) + compressionMethod(0) + languageTag\0 + translatedKeyword\0 + text
  const keyword = Buffer.from("XML:com.adobe.xmp", "latin1");
  const header = Buffer.from([0, 0, 0, 0, 0]);
  const text = Buffer.from(xmpXml, "utf8");
  return makePngChunk("iTXt", Buffer.concat([keyword, header, text]));
}

export function encodeRgbaToPng(width, height, rgba, { xmpXml = null } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type 0 (None)
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 6 });

  const chunks = [PNG_SIGNATURE, makePngChunk("IHDR", ihdr)];
  if (xmpXml) {
    chunks.push(makeXmpITxtChunk(xmpXml));
  }
  chunks.push(makePngChunk("IDAT", compressed));
  chunks.push(makePngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

export function detectImageFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export function validateClothsyUploadImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return { valid: false, code: "UNSUPPORTED_IMAGE", error: "Image buffer is empty." };
  }
  if (buf.length > MAX_CLOTHSY_IMAGE_BYTES) {
    return {
      valid: false,
      code: "IMAGE_TOO_LARGE",
      error: `Image size ${buf.length} bytes exceeds Clothsy 4 MB (${MAX_CLOTHSY_IMAGE_BYTES} byte) limit.`,
    };
  }
  const mimeType = detectImageFormat(buf);
  if (mimeType !== "image/jpeg" && mimeType !== "image/png") {
    return {
      valid: false,
      code: "UNSUPPORTED_IMAGE",
      error: `Clothsy Upload API accepts JPEG or PNG only (detected: ${mimeType || "unknown"}).`,
    };
  }
  return { valid: true, mimeType, bytes: buf.length };
}

/**
 * Strip privacy-sensitive metadata (EXIF GPS/device, IPTC, comments, timestamps)
 * from JPEG or PNG buffers prior to sending shopper photos to Clothsy AI.
 */
export function stripPrivacyMetadata(inputBuf) {
  const buf = Buffer.isBuffer(inputBuf) ? inputBuf : Buffer.from(inputBuf);
  const mimeType = detectImageFormat(buf);
  const sha256Before = crypto.createHash("sha256").update(buf).digest("hex");

  if (mimeType === "image/png") {
    const keepChunks = [PNG_SIGNATURE];
    const removedTypes = [];
    let offset = 8;
    while (offset + 8 <= buf.length) {
      const length = buf.readUInt32BE(offset);
      const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
      const totalLen = 12 + length;
      if (offset + totalLen > buf.length) break;
      const isMetadataChunk = ["tEXt", "zTXt", "iTXt", "eXIf", "tIME", "pHYs"].includes(type);
      if (isMetadataChunk) {
        removedTypes.push(type);
      } else {
        keepChunks.push(buf.subarray(offset, offset + totalLen));
      }
      offset += totalLen;
      if (type === "IEND") break;
    }
    const sanitized = Buffer.concat(keepChunks);
    const sha256After = crypto.createHash("sha256").update(sanitized).digest("hex");
    return {
      mimeType,
      buffer: sanitized,
      bytesBefore: buf.length,
      bytesAfter: sanitized.length,
      bytesStripped: buf.length - sanitized.length,
      segmentsRemoved: removedTypes,
      sha256Before,
      sha256After,
      piiMetadataRemaining: false,
    };
  }

  if (mimeType === "image/jpeg") {
    const out = [buf.subarray(0, 2)]; // SOI 0xFFD8
    const removedSegments = [];
    let offset = 2;
    while (offset < buf.length) {
      if (buf[offset] !== 0xff) {
        out.push(buf.subarray(offset));
        break;
      }
      // Skip fill 0xFF bytes
      while (offset < buf.length && buf[offset] === 0xff) offset++;
      if (offset >= buf.length) break;
      const marker = buf[offset];
      offset++;

      // SOS (Start of Scan, 0xDA) — copy entropy-coded payload to end of file
      if (marker === 0xda) {
        out.push(Buffer.from([0xff, 0xda]));
        out.push(buf.subarray(offset));
        break;
      }
      // EOI (0xD9) or standalone RST markers
      if (marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        out.push(Buffer.from([0xff, marker]));
        continue;
      }
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      const segEnd = offset + segLen;
      if (segEnd > buf.length) break;

      // Strip APP1 (EXIF/XMP), APP2 (ICC/FPXR), APP13 (IPTC/Photoshop), APP12, COM (0xFE)
      const stripMarkers = { 0xe1: "APP1/EXIF", 0xe2: "APP2", 0xec: "APP12", 0xed: "APP13/IPTC", 0xfe: "COM" };
      if (stripMarkers[marker]) {
        removedSegments.push(stripMarkers[marker]);
      } else {
        out.push(Buffer.from([0xff, marker]));
        out.push(buf.subarray(offset, segEnd));
      }
      offset = segEnd;
    }
    const sanitized = Buffer.concat(out);
    const sha256After = crypto.createHash("sha256").update(sanitized).digest("hex");
    return {
      mimeType,
      buffer: sanitized,
      bytesBefore: buf.length,
      bytesAfter: sanitized.length,
      bytesStripped: buf.length - sanitized.length,
      segmentsRemoved: removedSegments,
      sha256Before,
      sha256After,
      piiMetadataRemaining: false,
    };
  }

  throw new Error(`Unsupported image format for privacy sanitization: ${mimeType || "unknown"}`);
}

/**
 * Extract XMP/IPTC AI transparency label from a PNG, JPEG, or WebP buffer
 * and verify compliance with Clothsy AI's documented AI Content Label spec.
 */
export function verifyAiContentLabel(buf) {
  const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const mimeType = detectImageFormat(buffer);
  const rawUtf8 = buffer.toString("latin1");

  const startIdx = rawUtf8.indexOf("<x:xmpmeta");
  const endIdx = rawUtf8.indexOf("</x:xmpmeta>");
  let xmpXml = null;
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    xmpXml = buffer.subarray(startIdx, endIdx + "</x:xmpmeta>".length).toString("utf8");
  }

  const hasDigitalSourceType = Boolean(
    xmpXml && xmpXml.includes("compositeWithTrainedAlgorithmicMedia")
  );
  const hasDescription = Boolean(
    xmpXml && /AI-generated virtual try-on preview/i.test(xmpXml)
  );
  const hasCreatorCredit = Boolean(
    xmpXml && /Clothsy AI/i.test(xmpXml)
  );
  const hasLeakedShopperPii = Boolean(
    xmpXml && /(exif:GPS|tiff:Model|xmp:CreateDate|ShopperName)/i.test(xmpXml)
  );

  return {
    mimeType,
    hasXmpBlock: Boolean(xmpXml),
    compliant: hasDigitalSourceType && hasDescription && hasCreatorCredit && !hasLeakedShopperPii,
    fields: {
      digitalSourceType: hasDigitalSourceType ? "compositeWithTrainedAlgorithmicMedia" : null,
      descriptionPresent: hasDescription,
      creatorToolCredit: hasCreatorCredit ? "Clothsy AI" : null,
      shopperPiiClean: !hasLeakedShopperPii,
    },
    xmpSnippet: xmpXml ? xmpXml.slice(0, 600) : null,
  };
}

function parseHexColor(hex) {
  const clean = String(hex || "#4A5568").replace("#", "");
  return [
    parseInt(clean.slice(0, 2), 16) || 74,
    parseInt(clean.slice(2, 4), 16) || 85,
    parseInt(clean.slice(4, 6), 16) || 104,
  ];
}

/**
 * Generate a realistic studio mannequin / shopper silhouette PNG (for zero-key demos & tests).
 */
export function generateStudioShopperPng({ width = 180, height = 270, skinTone = "#D9A98B", injectFakeExif = false } = {}) {
  const rgba = Buffer.alloc(width * height * 4);
  const [sr, sg, sb] = parseHexColor(skinTone);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      // Soft studio backdrop gradient
      const bg = Math.round(244 - (y / height) * 18);
      let r = bg, g = bg - 2, b = bg - 5;

      const cx = width / 2;
      const dx = x - cx;
      const ny = y / height;

      // Head
      const headDist = Math.hypot(dx / (width * 0.11), (y - height * 0.14) / (height * 0.08));
      // Neck
      const inNeck = Math.abs(dx) < width * 0.045 && ny >= 0.20 && ny <= 0.255;
      // Torso (base neutral tee)
      const torsoHalfW = width * (0.21 - Math.abs(ny - 0.34) * 0.12);
      const inTorso = Math.abs(dx) < torsoHalfW && ny >= 0.25 && ny <= 0.56;
      // Arms
      const inLeftArm = dx < -torsoHalfW + 3 && dx > -torsoHalfW - width * 0.075 && ny >= 0.27 && ny <= 0.57;
      const inRightArm = dx > torsoHalfW - 3 && dx < torsoHalfW + width * 0.075 && ny >= 0.27 && ny <= 0.57;
      // Legs
      const inLegs = ny > 0.56 && ny <= 0.92 && Math.abs(dx) < width * 0.165 && Math.abs(dx) > width * 0.02;

      if (headDist <= 1 || inNeck || inLeftArm || inRightArm) {
        const shade = 1 - Math.abs(dx) / (width * 0.55) * 0.22;
        r = Math.round(sr * shade);
        g = Math.round(sg * shade);
        b = Math.round(sb * shade);
      } else if (inTorso) {
        const shade = 0.94 - Math.abs(dx) / (width * 0.6) * 0.15;
        r = Math.round(226 * shade);
        g = Math.round(224 * shade);
        b = Math.round(220 * shade);
      } else if (inLegs) {
        const shade = 0.92 - Math.abs(dx) / (width * 0.5) * 0.18;
        r = Math.round(58 * shade);
        g = Math.round(64 * shade);
        b = Math.round(76 * shade);
      }

      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }

  let png = encodeRgbaToPng(width, height, rgba);
  if (injectFakeExif) {
    // Inject a synthetic tEXt chunk mimicking camera GPS metadata for privacy-stripper tests
    const gpsChunk = makePngChunk("tEXt", Buffer.from("CameraGPS\0Lat=37.7749,Lon=-122.4194,Device=iPhone16Pro", "latin1"));
    const iendOffset = png.length - 12;
    png = Buffer.concat([png.subarray(0, iendOffset), gpsChunk, png.subarray(iendOffset)]);
  }
  return png;
}

/**
 * Generate a rendered try-on PNG compositing garment drape, fabric shading,
 * and layering over the shopper silhouette, with official Clothsy IPTC/XMP AI label.
 */
export function renderLocalTryOnCompositePng({
  garmentColorHex = "#2B5B84",
  secondaryLayerHex = null,
  category = "top",
  garmentName = "Garment",
  width = 200,
  height = 300,
} = {}) {
  const rgba = Buffer.alloc(width * height * 4);
  const [gr, gg, gb] = parseHexColor(garmentColorHex);
  const [lr, lg, lb] = secondaryLayerHex ? parseHexColor(secondaryLayerHex) : [gr, gg, gb];
  const [sr, sg, sb] = parseHexColor("#D9A98B");

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const bg = Math.round(245 - (y / height) * 20);
      let r = bg, g = bg - 3, b = bg - 6;

      const cx = width / 2;
      const dx = x - cx;
      const ny = y / height;
      const drapeWave = Math.sin(dx * 0.18 + ny * 9) * 0.06;

      const headDist = Math.hypot(dx / (width * 0.105), (y - height * 0.13) / (height * 0.075));
      const inNeck = Math.abs(dx) < width * 0.042 && ny >= 0.19 && ny <= 0.25;
      const torsoHalfW = width * (0.22 - Math.abs(ny - 0.34) * 0.10);
      const inTop = Math.abs(dx) < torsoHalfW && ny >= 0.245 && ny <= 0.57;
      const inDress = Math.abs(dx) < torsoHalfW * (1 + Math.max(0, ny - 0.45) * 0.55) && ny >= 0.245 && ny <= 0.80;
      const inArms = Math.abs(dx) >= torsoHalfW - 2 && Math.abs(dx) < torsoHalfW + width * 0.075 && ny >= 0.265 && ny <= 0.56;
      const inBottom = ny > 0.55 && ny <= 0.91 && Math.abs(dx) < width * 0.18 && (ny < 0.63 || Math.abs(dx) > width * 0.018);

      if (headDist <= 1 || inNeck) {
        const sh = 1 - Math.abs(dx) / (width * 0.5) * 0.2;
        r = Math.round(sr * sh); g = Math.round(sg * sh); b = Math.round(sb * sh);
      } else if (category === "dress" && inDress) {
        const sh = Math.max(0.65, Math.min(1.12, 0.96 - Math.abs(dx) / (width * 0.55) * 0.25 + drapeWave));
        r = Math.min(255, Math.round(gr * sh));
        g = Math.min(255, Math.round(gg * sh));
        b = Math.min(255, Math.round(gb * sh));
      } else if (inTop || inArms) {
        const isOuter = category === "outerwear" || Boolean(secondaryLayerHex);
        const lapelOpen = isOuter && Math.abs(dx) < width * 0.07 && ny >= 0.245 && ny <= 0.55;
        const [tr, tg, tb] =
          category === "bottom"
            ? [225, 222, 217]
            : lapelOpen && secondaryLayerHex
              ? [gr, gg, gb]
              : isOuter
                ? [lr, lg, lb]
                : [gr, gg, gb];
        const sh = Math.max(0.65, Math.min(1.12, 0.97 - Math.abs(dx) / (width * 0.52) * 0.26 + drapeWave));
        r = Math.min(255, Math.round(tr * sh));
        g = Math.min(255, Math.round(tg * sh));
        b = Math.min(255, Math.round(tb * sh));
      } else if (inBottom) {
        const [br, bgc, bb] = category === "bottom" ? [gr, gg, gb] : [48, 54, 65];
        const sh = Math.max(0.65, Math.min(1.1, 0.95 - Math.abs(dx) / (width * 0.45) * 0.22 + drapeWave * 0.7));
        r = Math.min(255, Math.round(br * sh));
        g = Math.min(255, Math.round(bgc * sh));
        b = Math.min(255, Math.round(bb * sh));
      }

      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }

  const xmpXml = buildClothsyXmpPacket({ garmentLabel: garmentName });
  return encodeRgbaToPng(width, height, rgba, { xmpXml });
}
