import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Targa, verify } from "../src/index";

/** operationId in openapi.yaml -> the method, as a path from the client. */
const METHODS: Record<string, string | null> = {
  getHealth: "health",
  getKey: "key",
  sendEvent: "check",
  sendEventBatch: "batch",
  listLaterVerdicts: "laterVerdicts",
  getVerdict: "getVerdict",
  getEventVerdict: "events.verdict",
  deleteEvent: "events.delete",
  sendFeedback: "feedback",
  listSpaces: "spaces.list",
  getSpace: "spaces.get",
  putSpace: "spaces.set",
  patchSpace: "spaces.update",
  deleteSpace: "spaces.delete",
  exportSpace: "spaces.export",
  deleteActor: "actors.delete",
  listPolicies: "policies.list",
  getPolicy: "policies.get",
  putPolicy: "policies.set",
  deletePolicy: "policies.delete",
  listEntries: "lists.list",
  putListEntry: "lists.add",
  deleteListEntry: "lists.remove",
  addListEntries: "lists.addMany",
  removeListEntries: "lists.removeMany",
  getUsage: "usage",
  getWebhook: "webhook.get",
  putWebhook: "webhook.set",
  deleteWebhook: "webhook.delete",
  rotateWebhookSecret: "webhook.rotate",
  testWebhook: "webhook.test",
  replayWebhook: "webhook.replay",
  receiveVerdict: null, // a webhook Targa sends: `verify` reads it
  receiveWebhookTest: null, // the delivery `webhook.test` sends: `verify` reads it too
};

const SPEC =
  process.env.TARGA_API_SPEC ??
  fileURLToPath(new URL("../../targa-api-spec/openapi.yaml", import.meta.url));

describe("the specification", () => {
  it("has a method for every operation", () => {
    const targa = new Targa("tg_test_x") as unknown as Record<string, unknown>;
    for (const [operation, path] of Object.entries(METHODS)) {
      let target: unknown = path === null ? verify : targa;
      for (const part of path?.split(".") ?? []) {
        target = (target as Record<string, unknown>)[part];
      }
      expect(typeof target, operation).toBe("function");
    }
  });

  it.skipIf(!existsSync(SPEC))("lists exactly the operations of the table", () => {
    const text = readFileSync(SPEC, "utf8");
    const inSpec = new Set([...text.matchAll(/^\s+operationId:\s*(\w+)\s*$/gm)].map((m) => m[1]));
    expect(inSpec).toEqual(new Set(Object.keys(METHODS)));
  });
});
