// Checks the built ESM bundle: run `npm run build` first.
import assert from "node:assert/strict";
import { Targa, VERSION, signWebhook, verify } from "../dist/index.js";

const fetch = async () =>
  new Response(JSON.stringify({ id: "vd_1", level: "green", recommended: "allow" }), {
    headers: { "content-type": "application/json" },
  });
const verdict = await new Targa("tg_test_x", { fetch }).check({ id: "e", space: "s", actor: "a" });
assert.equal(verdict.level, "green");
const secret = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
const signature = await signWebhook(secret, "wh_1", 1_800_000_000, "{}");
const headers = {
  "webhook-id": "wh_1",
  "webhook-timestamp": "1800000000",
  "webhook-signature": signature,
};
assert.deepEqual(await verify(secret, headers, "{}", { now: 1_800_000_000 }), {});
console.log(`esm ok ${VERSION}`);
