// Checks the built CommonJS bundle: run `npm run build` first.
const assert = require("node:assert/strict");
const { Targa, VERSION } = require("../dist/index.cjs");

const fetch = async () =>
  new Response(JSON.stringify({ id: "vd_1", level: "green", recommended: "allow" }), {
    headers: { "content-type": "application/json" },
  });
new Targa("tg_test_x", { fetch }).check({ id: "e", space: "s", actor: "a" }).then((verdict) => {
  assert.equal(verdict.level, "green");
  console.log(`cjs ok ${VERSION}`);
});
