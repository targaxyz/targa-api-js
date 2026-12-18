import { afterEach, describe, expect, it, vi } from "vitest";
import {
  signWebhook,
  verify,
  verifyWebhook,
  WebhookDispatcher,
  WebhookVerificationError,
  type Verdict,
} from "../src/index";
import { CONVERSATION, rejection, VERDICT } from "./helpers";

const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));
const SECRET = `whsec_${b64(Array.from({ length: 32 }, (_, i) => i))}`;
const OTHER = `whsec_${b64(Array.from({ length: 32 }, (_, i) => i + 32))}`;
const NOW = 1_800_000_000;

async function delivery(
  options: { verdict?: unknown; secrets?: string[]; timestamp?: number; envelope?: unknown } = {},
) {
  const timestamp = options.timestamp ?? NOW;
  const body = JSON.stringify(
    options.envelope ?? {
      id: "wh_1",
      type: "verdict.created",
      timestamp: "2027-02-01T10:00:00Z",
      cursor: "vc_1042",
      data: options.verdict ?? VERDICT,
      later: 1,
    },
  );
  const signatures = await Promise.all(
    (options.secrets ?? [SECRET]).map((secret) => signWebhook(secret, "wh_1", timestamp, body)),
  );
  const headers: Record<string, string> = {
    "Webhook-Id": "wh_1",
    "Webhook-Timestamp": String(timestamp),
    "Webhook-Signature": signatures.join(" "),
  };
  return { headers, body };
}

async function refused(promise: Promise<unknown>): Promise<string> {
  const error = await rejection(promise);
  expect(error).toBeInstanceOf(WebhookVerificationError);
  expect((error as Error).name).toBe("WebhookVerificationError");
  return (error as Error).message;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("verify", () => {
  it("makes the Standard Webhooks signature", async () => {
    // The published Standard Webhooks test vector.
    const signature = await signWebhook(
      "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
      "msg_p5jXN8AQM9LWM0D4loKWxJek",
      1614265330,
      '{"test": 2432232314}',
    );
    expect(signature).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });

  it("returns the envelope of a valid delivery", async () => {
    const { headers, body } = await delivery();
    const envelope = await verify(SECRET, headers, body, { now: NOW });
    expect(envelope.id).toBe("wh_1");
    expect(envelope.timestamp).toBe("2027-02-01T10:00:00Z");
    expect(envelope).not.toHaveProperty("created");
    if (envelope.type !== "verdict.created") throw new Error("expected a verdict");
    expect(envelope.cursor).toBe("vc_1042");
    expect(envelope.data.level).toBe("red");
    expect(envelope.later).toBe(1);
    expect(verifyWebhook).toBe(verify);

    const bytes = new TextEncoder().encode(body);
    expect(await verify(SECRET, headers, bytes, { now: NOW })).toEqual(envelope);
    expect(await verify(SECRET, headers, bytes.buffer, { now: new Date(NOW * 1000) })).toEqual(
      envelope,
    );
    expect(await verify(SECRET.replace("whsec_", ""), headers, body, { now: NOW })).toEqual(
      envelope,
    );
  });

  it("returns a test delivery, and a type it does not know, as they came", async () => {
    const test = {
      id: "wh_1",
      type: "webhook.test",
      timestamp: "2027-02-01T10:00:00Z",
      data: { url: "https://example.com/hook" },
    };
    let sent = await delivery({ envelope: test });
    const envelope = await verify(SECRET, sent.headers, sent.body, { now: NOW });
    expect(envelope).toEqual(test);
    if (envelope.type !== "webhook.test") throw new Error("expected a test");
    expect(envelope.data.url).toBe("https://example.com/hook");
    expect(envelope).not.toHaveProperty("cursor");

    const later = { id: "wh_1", type: "something.new", timestamp: "t", data: [1, 2] };
    sent = await delivery({ envelope: later });
    expect(await verify(SECRET, sent.headers, sent.body, { now: NOW })).toEqual(later);
  });

  it("reads the clock when now is not given", async () => {
    vi.useFakeTimers();
    vi.setSystemTime((NOW + 1) * 1000);
    const { headers, body } = await delivery();
    expect((await verify(SECRET, headers, body)).id).toBe("wh_1");
    vi.setSystemTime((NOW + 301) * 1000);
    expect(await refused(verify(SECRET, headers, body))).toMatch(/too old/);
  });

  it("refuses a wrong secret", async () => {
    const { headers, body } = await delivery();
    expect(await refused(verify(OTHER, headers, body, { now: NOW }))).toBe("no signature matches");
  });

  it("accepts any of several secrets", async () => {
    const { headers, body } = await delivery({ secrets: [OTHER] });
    expect((await verify([SECRET, OTHER], headers, body, { now: NOW })).id).toBe("wh_1");
    expect((await verify([OTHER, SECRET], headers, body, { now: NOW })).id).toBe("wh_1");
    expect(await refused(verify([], headers, body, { now: NOW }))).toMatch(/no webhook secret/);
  });

  it("accepts any of several signatures", async () => {
    const { headers, body } = await delivery({ secrets: [OTHER, SECRET] });
    expect(headers["Webhook-Signature"]?.split(" ")).toHaveLength(2);
    expect((await verify(SECRET, headers, body, { now: NOW })).id).toBe("wh_1");
    expect((await verify(OTHER, headers, body, { now: NOW })).id).toBe("wh_1");
    headers["Webhook-Signature"] = `v2,abc  v1,bm9wZQ== v1,*** junk ${headers["Webhook-Signature"]}`;
    expect((await verify(SECRET, headers, body, { now: NOW })).id).toBe("wh_1");
  });

  it("does not count a signature of another version", async () => {
    const { headers, body } = await delivery();
    headers["Webhook-Signature"] = (headers["Webhook-Signature"] as string).replace("v1,", "v2,");
    expect(await refused(verify(SECRET, headers, body, { now: NOW }))).toBe("no signature matches");
  });

  it("refuses stale and future timestamps", async () => {
    const { headers, body } = await delivery();
    expect((await verify(SECRET, headers, body, { now: NOW + 300 })).id).toBe("wh_1");
    expect((await verify(SECRET, headers, body, { now: NOW - 300 })).id).toBe("wh_1");
    expect(await refused(verify(SECRET, headers, body, { now: NOW + 301 }))).toMatch(/too old/);
    expect(await refused(verify(SECRET, headers, body, { now: NOW - 301 }))).toMatch(/future/);
    expect((await verify(SECRET, headers, body, { now: NOW + 301, tolerance: 600 })).id).toBe(
      "wh_1",
    );
    expect(await refused(verify(SECRET, headers, body, { now: NOW + 11, tolerance: 10 }))).toMatch(
      /too old/,
    );
  });

  it("refuses a changed timestamp", async () => {
    const { headers, body } = await delivery();
    headers["Webhook-Timestamp"] = String(NOW + 1);
    expect(await refused(verify(SECRET, headers, body, { now: NOW }))).toBe("no signature matches");
    headers["Webhook-Timestamp"] = "noon";
    expect(await refused(verify(SECRET, headers, body, { now: NOW }))).toMatch(/not a number/);
  });

  it("refuses a tampered body or id", async () => {
    const { headers, body } = await delivery();
    expect(
      await refused(verify(SECRET, headers, body.replace("red", "green"), { now: NOW })),
    ).toBe("no signature matches");
    expect(
      await refused(verify(SECRET, { ...headers, "Webhook-Id": "wh_2" }, body, { now: NOW })),
    ).toBe("no signature matches");
  });

  it.each(["Webhook-Id", "Webhook-Timestamp", "Webhook-Signature"])(
    "refuses a delivery without %s",
    async (name) => {
      const { headers, body } = await delivery();
      const message = `the header ${name.toLowerCase()} is missing`;

      const { [name]: _removed, ...rest } = headers;
      expect(await refused(verify(SECRET, rest, body, { now: NOW }))).toBe(message);
      expect(
        await refused(verify(SECRET, { ...headers, [name]: undefined }, body, { now: NOW })),
      ).toBe(message);
      const fetchHeaders = new Headers(headers);
      fetchHeaders.delete(name);
      expect(await refused(verify(SECRET, fetchHeaders, body, { now: NOW }))).toBe(message);
    },
  );

  it("reads headers from a Headers object, a record in any case, and Node arrays", async () => {
    const { headers, body } = await delivery({ secrets: [OTHER, SECRET] });
    expect((await verify(SECRET, new Headers(headers), body, { now: NOW })).id).toBe("wh_1");
    const upper = Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [name.toUpperCase(), value]),
    );
    expect((await verify(SECRET, upper, body, { now: NOW })).id).toBe("wh_1");
    const node = {
      "webhook-id": "wh_1",
      "webhook-timestamp": String(NOW),
      "webhook-signature": (headers["Webhook-Signature"] as string).split(" "),
    };
    expect((await verify(SECRET, node, body, { now: NOW })).id).toBe("wh_1");
  });

  it("refuses a secret that is not base64", async () => {
    const { headers, body } = await delivery();
    expect(await refused(verify("whsec_!!!", headers, body, { now: NOW }))).toMatch(
      /not valid base64/,
    );
  });

  it.each(["not json", "[1]"])("refuses a signed body that is not an object: %s", async (body) => {
    const headers = {
      "webhook-id": "wh_1",
      "webhook-timestamp": String(NOW),
      "webhook-signature": await signWebhook(SECRET, "wh_1", NOW, body),
    };
    expect(await refused(verify(SECRET, headers, body, { now: NOW }))).toMatch(/not a JSON object/);
  });
});

describe("WebhookDispatcher", () => {
  it("routes by scope", async () => {
    const seen: unknown[][] = [];
    const hooks = new WebhookDispatcher(SECRET)
      .onEventVerdict((verdict) => {
        seen.push(["event", verdict]);
        return "event handled";
      })
      .onConversationVerdict(async (verdict, events, actors) => {
        seen.push(["conversation", verdict, events, actors]);
        return "conversation handled";
      });

    let sent = await delivery();
    expect(await hooks.handle(sent.headers, sent.body, { now: NOW })).toBe("event handled");
    expect(seen[0]?.[0]).toBe("event");
    expect((seen[0]?.[1] as Verdict).id).toBe("vd_1");

    sent = await delivery({ verdict: CONVERSATION });
    expect(await hooks.handle(sent.headers, sent.body, { now: NOW })).toBe("conversation handled");
    const [, verdict, events, actors] = seen[1] as [string, Verdict, unknown, unknown];
    expect(verdict.scope).toBe("conversation");
    expect(verdict.case_id).toBe("cs_1");
    expect(events).toEqual(CONVERSATION.events);
    expect(actors).toEqual(CONVERSATION.actors);

    // A verdict without a scope is an event verdict.
    const { scope: _scope, ...bare } = VERDICT;
    expect(await hooks.dispatch({ type: "verdict.created", data: bare })).toBe("event handled");

    // A conversation verdict without its lists still reaches the handler.
    const { events: _events, actors: _actors, ...thin } = CONVERSATION;
    await hooks.dispatch({ type: "verdict.created", data: thin });
    expect(seen[3]?.slice(2)).toEqual([[], []]);
  });

  it("routes a test delivery to its handler", async () => {
    const test = {
      id: "wh_1",
      type: "webhook.test",
      timestamp: "2027-02-01T10:00:00Z",
      data: { url: "https://example.com/hook" },
    };
    const seen: unknown[] = [];
    const hooks = new WebhookDispatcher(SECRET).onEventVerdict((verdict) => seen.push(verdict));
    const sent = await delivery({ envelope: test });
    // Without a handler it is ignored, and never taken for a verdict.
    expect(await hooks.handle(sent.headers, sent.body, { now: NOW })).toBeUndefined();
    expect(seen).toEqual([]);

    expect(
      hooks.onTest((envelope) => {
        seen.push(envelope);
        return envelope.data.url;
      }),
    ).toBe(hooks);
    expect(await hooks.handle(sent.headers, sent.body, { now: NOW })).toBe(
      "https://example.com/hook",
    );
    expect(seen).toEqual([test]);
  });

  it("ignores what it does not know", async () => {
    const hooks = new WebhookDispatcher();
    expect(await hooks.dispatch({ type: "verdict.created", data: VERDICT })).toBeUndefined();
    expect(await hooks.dispatch({ type: "verdict.created", data: CONVERSATION })).toBeUndefined();
    const called: unknown[] = [];
    hooks.onEventVerdict((verdict) => called.push(verdict));
    hooks.onConversationVerdict((verdict) => called.push(verdict));
    expect(await hooks.dispatch({ type: "something.new", data: VERDICT })).toBeUndefined();
    expect(
      await hooks.dispatch({ type: "verdict.created", data: { ...VERDICT, scope: "galaxy" } }),
    ).toBeUndefined();
    expect(await hooks.dispatch({ type: "verdict.created" })).toBeUndefined();
    expect(await hooks.dispatch({ type: "verdict.created", data: null })).toBeUndefined();
    expect(await hooks.dispatch({ type: "verdict.created", data: "text" })).toBeUndefined();
    expect(called).toEqual([]);
  });

  it("verifies before it dispatches", async () => {
    const called: unknown[] = [];
    const hooks = new WebhookDispatcher([OTHER], { tolerance: 10 });
    hooks.onEventVerdict((verdict) => called.push(verdict));
    expect(hooks.tolerance).toBe(10);
    expect(new WebhookDispatcher(SECRET).tolerance).toBe(300);

    let sent = await delivery();
    await refused(hooks.handle(sent.headers, sent.body, { now: NOW }));
    sent = await delivery({ secrets: [OTHER] });
    expect(await refused(hooks.handle(sent.headers, sent.body, { now: NOW + 11 }))).toMatch(
      /too old/,
    );
    expect(
      await refused(new WebhookDispatcher().handle(sent.headers, sent.body, { now: NOW })),
    ).toMatch(/no webhook secret/);
    expect(called).toEqual([]);

    await hooks.handle(sent.headers, sent.body, { now: NOW });
    expect(called).toHaveLength(1);

    // Without `now`, the clock decides.
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
    await hooks.handle(sent.headers, sent.body);
    expect(called).toHaveLength(2);
  });
});
