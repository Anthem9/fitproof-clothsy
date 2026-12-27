/**
 * Real Official `clothsy-ai@0.1.1` SDK Integration Tests.
 * Exercises genuine HTTP calls from `new Clothsy(...)` against our wire-fidelity
 * LocalClothsyServer covering every documented endpoint, idempotency replay,
 * automatic credit refund on failure, and all official error classes.
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  Clothsy,
  AuthenticationError,
  InsufficientCreditsError,
  TryOnFailedError,
  ValidationError,
  friendlyMessage,
} from "clothsy-ai";
import { LocalClothsyServer } from "../src/local-clothsy-server.mjs";
import { generateStudioShopperPng, renderLocalTryOnCompositePng, verifyAiContentLabel } from "../src/image-codec.mjs";

test("official clothsy-ai SDK executes account, upload, async poll, sync run, idempotency & refund", async () => {
  const srv = new LocalClothsyServer({
    validApiKey: "clothsy_live_test_sdk_key_9999",
    initialCredits: 5,
    asyncCompleteAfterPolls: 2,
  });
  const { baseUrl } = await srv.start(0);

  try {
    const client = new Clothsy({
      apiKey: "clothsy_live_test_sdk_key_9999",
      baseUrl,
      maxRetries: 0,
    });

    // 1. Free credit check
    assert.equal(await client.account.credits(), 5);

    // 2. Free image uploads (shopper + garment)
    const personPng = generateStudioShopperPng({ width: 64, height: 96 });
    const garmentPng = renderLocalTryOnCompositePng({ width: 64, height: 96, garmentColorHex: "#1E5945" });
    const upPerson = await client.images.upload(personPng, { filename: "shopper.png", contentType: "image/png" });
    const upGarment = await client.images.upload(garmentPng, { filename: "dress.png", contentType: "image/png" });
    assert.ok(upPerson.id.startsWith("img_"));
    assert.ok(upGarment.id.startsWith("img_"));
    assert.equal(await client.account.credits(), 5, "uploading must cost 0 credits");

    // 3. Async create + waitFor polling
    const statuses = [];
    const created = await client.tryons.create({
      person: { imageId: upPerson.id },
      garment: { imageId: upGarment.id },
      title: "FP-DRS-301 Bias-Cut Satin Midi Slip Dress",
      consent: true,
      idempotencyKey: "idem_async_test_00001",
    });
    assert.equal(created.status, "pending");
    const completed = await client.tryons.waitFor(created.id, {
      intervalMs: 10,
      timeoutMs: 5000,
      onStatus: (s) => statuses.push(s.status),
    });
    assert.equal(completed.status, "success");
    assert.ok(completed.resultUrl.endsWith(".png"));
    assert.ok(statuses.includes("pending") && statuses.includes("success"));
    assert.equal(await client.account.credits(), 4);

    // 4. Verify returned try-on PNG carries valid Clothsy IPTC/XMP AI content label
    const imgResp = await fetch(completed.resultUrl);
    assert.equal(imgResp.status, 200);
    const imgBuf = Buffer.from(await imgResp.arrayBuffer());
    const audit = verifyAiContentLabel(imgBuf);
    assert.equal(audit.compliant, true);
    assert.equal(audit.fields.digitalSourceType, "compositeWithTrainedAlgorithmicMedia");

    // 5. Idempotency replay with same key must NOT deduct another credit
    const replay = await client.tryons.create({
      person: { imageId: upPerson.id },
      garment: { imageId: upGarment.id },
      title: "FP-DRS-301 Bias-Cut Satin Midi Slip Dress",
      consent: true,
      idempotencyKey: "idem_async_test_00001",
    });
    assert.equal(replay.id, created.id);
    assert.equal(await client.account.credits(), 4, "idempotent replay must not charge again");

    // 6. Sync run (`POST /tryons/sync`)
    const syncRes = await client.tryons.run({
      person: { imageId: upPerson.id },
      garment: { imageId: upGarment.id },
      title: "FP-OUT-202 Kinetic Blazer",
      consent: true,
      idempotencyKey: "idem_sync_test_00002",
    });
    assert.equal(syncRes.status, "success");
    assert.equal(await client.account.credits(), 3);

    // 7. Failed try-on throws TryOnFailedError AND automatically refunds the credit
    await assert.rejects(
      () =>
        client.tryons.run({
          person: { imageId: upPerson.id },
          garment: { imageId: upGarment.id },
          title: "__FORCE_FAIL__ test refund",
          consent: true,
          idempotencyKey: "idem_fail_refund_00003",
        }),
      (err) => err instanceof TryOnFailedError
    );
    assert.equal(await client.account.credits(), 3, "failed try-on must refund credit");

    // 8. Client-side consent: false rejected with ValidationError
    await assert.rejects(
      () =>
        client.tryons.create({
          person: { imageId: upPerson.id },
          garment: { imageId: upGarment.id },
          consent: false,
        }),
      (err) => err instanceof ValidationError
    );

    // 9. Bad API key throws AuthenticationError (401)
    const badClient = new Clothsy({ apiKey: "clothsy_live_wrong_key", baseUrl, maxRetries: 0 });
    await assert.rejects(() => badClient.account.credits(), (err) => err instanceof AuthenticationError);

    // 10. Exhausted credits throws InsufficientCreditsError (402) + safe friendlyMessage()
    srv.credits = 0;
    await assert.rejects(
      () =>
        client.tryons.create({
          person: { imageId: upPerson.id },
          garment: { imageId: upGarment.id },
          consent: true,
          idempotencyKey: "idem_empty_credits_00004",
        }),
      (err) => {
        assert.ok(err instanceof InsufficientCreditsError);
        const msg = friendlyMessage(err);
        assert.ok(typeof msg === "string" && msg.length > 0 && !msg.includes("clothsy_live_"));
        return true;
      }
    );
  } finally {
    await srv.stop();
  }
});
