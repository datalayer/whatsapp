import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { SolrWorkQueue } from "../../src/solr/queue.js";
import type { SolrRecords } from "../../src/solr/records.js";
import { SolrWhatsAppStore } from "../../src/solr-store.js";
import { MemoryStore, wamidHash, type WhatsAppStore } from "../../src/store.js";
import { BODY_LIMIT } from "../../src/verify.js";
import { webhookRoutes, type WhatsAppJob } from "../../src/webhook.js";
import {
  ALICE,
  ALICE_PHONE,
  APP_SECRET,
  BUSINESS_PHONE,
  capturingLogger,
  message,
  PHONE_NUMBER_ID,
  serve,
  sign,
  WABA,
  webhook,
} from "../support/meta.js";
import { RecordingQueue } from "../support/queue.js";
import { solrTestUrl, testCollection } from "../support/solr.js";
import {
  APP_ID,
  installation,
  testCipher,
  VERIFY_TOKEN,
} from "../support/worker.js";

/** The brought app's own address. */
const ADDRESS = `/whatsapp/apps/${APP_ID}/events`;

/**
 * Meta's webhook on a real socket, at a brought app's own address: the
 * endpoint verification with the verify token brought, the signature with
 * the app's secret over the raw
 * body, the 3 MB cap, each message claimed once by its wamid,
 * statuses kept as each message's furthest, 200 at once, and 500 when
 * nothing could be persisted, so that Meta tries again.
 */

type Endpoint = Readonly<{
  url: string;
  post(body: string, signature?: string | null): Promise<Response>;
  lines: string[];
}>;

describe("the webhook on a real socket", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function endpoint(
    queue: RecordingQueue<WhatsAppJob>,
    store: WhatsAppStore = new MemoryStore(),
  ): Promise<Endpoint> {
    const { lines, logger } = capturingLogger();
    const cipher = testCipher();
    await store.saveInstallation(installation(cipher));
    const served = await serve(
      webhookRoutes({
        cipher,
        logger,
        queue,
        store,
      }),
    );
    close = served.close;
    return {
      lines,
      post: (body, signature = sign(body)) =>
        fetch(`${served.url}${ADDRESS}`, {
          body,
          headers: {
            "content-type": "application/json",
            ...(signature === null ? {} : { "x-hub-signature-256": signature }),
          },
          method: "POST",
        }),
      url: served.url,
    };
  }

  it("answers Meta's verification with its challenge, and nothing else", async () => {
    const { url } = await endpoint(new RecordingQueue());
    const verify = (mode: string, token: string, challenge = "1158201444") =>
      fetch(
        `${url}${ADDRESS}?hub.mode=${mode}&hub.verify_token=${encodeURIComponent(token)}&hub.challenge=${challenge}`,
      );
    const answered = await verify("subscribe", VERIFY_TOKEN);
    expect(answered.status).toBe(200);
    expect(await answered.text()).toBe("1158201444");
    expect((await verify("subscribe", "another-verify-token")).status).toBe(
      403,
    );
    expect((await verify("unsubscribe", VERIFY_TOKEN)).status).toBe(403);
    expect((await verify("subscribe", VERIFY_TOKEN, "")).status).toBe(403);
    expect((await fetch(`${url}${ADDRESS}`)).status).toBe(403);
    // The app's secret is not its verify token.
    expect((await verify("subscribe", APP_SECRET)).status).toBe(403);
  });

  it("serves no shared address, and refuses an app nobody brought before reading anything", async () => {
    const queue = new RecordingQueue<WhatsAppJob>();
    const { url, lines } = await endpoint(queue);
    const body = webhook({ messages: [message("wamid.N1")] });
    const deliver = (path: string) =>
      fetch(`${url}${path}`, {
        body,
        headers: { "x-hub-signature-256": sign(body) },
        method: "POST",
      });
    for (const path of [
      "/whatsapp/webhook",
      "/whatsapp/apps/events",
      "/whatsapp/apps/2000000000000003/events",
      "/whatsapp/apps/not-an-app/events",
    ]) {
      expect((await fetch(`${url}${path}`)).status).toBe(404);
      expect((await deliver(path)).status).toBe(404);
    }
    expect(queue.items).toEqual([]);
    expect(lines.join("\n")).toContain("webhook.unknown_app");
  });

  it("refuses the address of an app whose numbers were all removed", async () => {
    const queue = new RecordingQueue<WhatsAppJob>();
    const store = new MemoryStore();
    const { post, url } = await endpoint(queue, store);
    await store.removeInstallation(WABA, PHONE_NUMBER_ID, new Date());
    const body = webhook({ messages: [message("wamid.N2")] });
    expect((await post(body)).status).toBe(404);
    expect(
      (
        await fetch(
          `${url}${ADDRESS}?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(VERIFY_TOKEN)}&hub.challenge=42`,
        )
      ).status,
    ).toBe(404);
    expect(queue.items).toEqual([]);
  });

  it("claims a valid message once, without a phone number, and answers 200", async () => {
    const queue = new RecordingQueue<WhatsAppJob>();
    const { post, lines } = await endpoint(queue);
    const body = webhook({ messages: [message("wamid.A1")] });
    const answered = await post(body);
    expect(answered.status).toBe(200);
    expect(queue.items).toEqual([
      {
        item: {
          at: "2026-10-22T12:00:00.000Z",
          kind: "message",
          phoneNumberId: PHONE_NUMBER_ID,
          profileName: "Alice",
          text: "Hello",
          type: "text",
          userId: ALICE,
          wabaId: WABA,
          wamid: "wamid.A1",
        },
        key: `message:${wamidHash("wamid.A1")}`,
      },
    ]);
    const kept = JSON.stringify(queue.items) + lines.join("\n");
    expect(kept).not.toContain(ALICE_PHONE);
    expect(kept).not.toContain(BUSINESS_PHONE);
    expect(lines.join("\n")).not.toContain("Hello");
  });

  it("refuses a forged, an unsigned and a changed body with 401, keeping nothing", async () => {
    const queue = new RecordingQueue<WhatsAppJob>();
    const { post } = await endpoint(queue);
    const body = webhook({ messages: [message("wamid.F1")] });
    expect((await post(body, sign(body, "another-app-secret"))).status).toBe(
      401,
    );
    expect((await post(body, null)).status).toBe(401);
    expect((await post(body, "sha256=not-hex")).status).toBe(401);
    const changed = body.replace("Hello", "Pay Eve");
    expect((await post(changed, sign(body))).status).toBe(401);
    expect(queue.items).toEqual([]);
  });

  it("answers a replayed request 200 and claims nothing more", async () => {
    const queue = new RecordingQueue<WhatsAppJob>();
    const { post } = await endpoint(queue);
    const body = webhook({ messages: [message("wamid.R1")] });
    expect((await post(body)).status).toBe(200);
    expect((await post(body)).status).toBe(200);
    expect((await post(body)).status).toBe(200);
    expect(queue.items.map(({ key }) => key)).toEqual([
      `message:${wamidHash("wamid.R1")}`,
    ]);
  });

  it("claims only the new message of a duplicate batch", async () => {
    const queue = new RecordingQueue<WhatsAppJob>();
    const { post, lines } = await endpoint(queue);
    expect(
      (await post(webhook({ messages: [message("wamid.D1")] }))).status,
    ).toBe(200);
    const batch = webhook({
      messages: [
        message("wamid.D1"),
        message("wamid.D2", { text: { body: "And then?" }, type: "text" }),
      ],
    });
    expect((await post(batch)).status).toBe(200);
    expect(queue.items.map(({ key }) => key)).toEqual([
      `message:${wamidHash("wamid.D1")}`,
      `message:${wamidHash("wamid.D2")}`,
    ]);
    expect(JSON.parse(lines.at(-1) ?? "{}")).toMatchObject({
      claimed: 1,
      duplicates: 1,
      event: "webhook.received",
    });
  });

  it("refuses a body past 3 MB with 413 before reading it all, keeping nothing", async () => {
    const queue = new RecordingQueue<WhatsAppJob>();
    const { post } = await endpoint(queue);
    const padding = "x".repeat(BODY_LIMIT);
    const body = webhook({ messages: [message("wamid.O1")], padding });
    expect(Buffer.byteLength(body)).toBeGreaterThan(BODY_LIMIT);
    expect((await post(body)).status).toBe(413);
    expect(queue.items).toEqual([]);
    // Just under the cap is read, signed and taken.
    const under = webhook({
      messages: [message("wamid.O2")],
      padding: "x".repeat(BODY_LIMIT - 2048),
    });
    expect(Buffer.byteLength(under)).toBeLessThanOrEqual(BODY_LIMIT);
    expect((await post(under)).status).toBe(200);
    expect(queue.items.map(({ key }) => key)).toEqual([
      `message:${wamidHash("wamid.O2")}`,
    ]);
  });

  it("answers 500 when nothing could be persisted, and takes Meta's retry once", async () => {
    const queue = new RecordingQueue<WhatsAppJob>();
    const { post, lines } = await endpoint(queue);
    const body = webhook({ messages: [message("wamid.U1")] });
    queue.failures = 1;
    expect((await post(body)).status).toBe(500);
    expect(queue.items).toEqual([]);
    expect(lines.join("\n")).toContain("webhook.not_persisted");
    expect((await post(body)).status).toBe(200);
    expect((await post(body)).status).toBe(200);
    expect(queue.items.map(({ key }) => key)).toEqual([
      `message:${wamidHash("wamid.U1")}`,
    ]);
  });

  it("answers 500 when a status could not be kept", async () => {
    const queue = new RecordingQueue<WhatsAppJob>();
    const failing: WhatsAppStore = Object.assign(new MemoryStore(), {
      applyStatus: () => Promise.reject(new Error("The store is down.")),
    });
    const { post } = await endpoint(queue, failing);
    const body = webhook({
      statuses: [{ id: "wamid.S0", status: "sent", timestamp: "1792670400" }],
    });
    expect((await post(body)).status).toBe(500);
  });

  it("keeps each sent message's furthest status, out of order and repeated", async () => {
    const store = new MemoryStore();
    const { lines, post } = await endpoint(new RecordingQueue(), store);
    const status = (status: string, timestamp: string, extra = {}) =>
      webhook({
        statuses: [
          {
            id: "wamid.S1",
            recipient_id: ALICE_PHONE,
            recipient_user_id: ALICE,
            status,
            timestamp,
            ...extra,
          },
        ],
      });
    expect((await post(status("delivered", "1792670402"))).status).toBe(200);
    expect((await post(status("sent", "1792670401"))).status).toBe(200);
    expect(await store.status("wamid.S1")).toMatchObject({
      phoneNumberId: PHONE_NUMBER_ID,
      status: "delivered",
    });
    expect((await post(status("read", "1792670403"))).status).toBe(200);
    expect((await store.status("wamid.S1"))?.status).toBe("read");
    expect(
      (
        await post(
          status("failed", "1792670404", { errors: [{ code: 131056 }] }),
        )
      ).status,
    ).toBe(200);
    expect(await store.status("wamid.S1")).toMatchObject({
      errorCode: 131056,
      status: "failed",
    });
    expect(JSON.stringify(await store.status("wamid.S1"))).not.toContain(
      ALICE_PHONE,
    );
    // A failure is said in the logs by Meta's code, and by nothing that names anybody.
    const failed = lines.filter((line) => line.includes('"message.failed"'));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain('"meta_error":131056');
    for (const line of failed) {
      expect(line).not.toContain(ALICE_PHONE);
      expect(line).not.toContain("wamid.S1");
    }
  });

  it("hands account events to the worker once, without phone numbers, and sets calls aside", async () => {
    const queue = new RecordingQueue<WhatsAppJob>();
    const { post } = await endpoint(queue);
    const update = webhook(
      {
        event: "PARTNER_REMOVED",
        phone_number: BUSINESS_PHONE,
        waba_info: { waba_id: WABA },
      },
      "account_update",
    );
    expect((await post(update)).status).toBe(200);
    expect((await post(update)).status).toBe(200);
    expect(queue.items).toHaveLength(1);
    expect(queue.items[0]?.item).toEqual({
      appId: APP_ID,
      field: "account_update",
      kind: "account",
      value: { event: "PARTNER_REMOVED", waba_info: { waba_id: WABA } },
      wabaId: WABA,
    });
    expect((await post(webhook({ calls: [] }, "calls"))).status).toBe(200);
    expect(queue.items).toHaveLength(1);
  });

  it("answers a signed body that is not Meta's webhook 400", async () => {
    const queue = new RecordingQueue<WhatsAppJob>();
    const { post } = await endpoint(queue);
    expect((await post("not json")).status).toBe(400);
    expect(
      (await post(JSON.stringify({ object: "page", entry: [] }))).status,
    ).toBe(400);
    expect(queue.items).toEqual([]);
  });
});

/**
 * The same ingress on Solr (`DATALAYER_SOLR_TEST_URL`, the file's own
 * throwaway collection): the claim and its job written under the claim's
 * lock, a replay and a duplicate claiming nothing, the statuses' rank held
 * under the status's lock.
 */
describe.runIf(Boolean(solrTestUrl))("the webhook on Solr", () => {
  let records: SolrRecords;
  let close: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    records = await testCollection("test_whatsapp_webhook");
  }, 60_000);
  afterAll(async () => {
    await close?.();
  });

  it("claims each message once and keeps its job with its claim", async () => {
    const queue = new SolrWorkQueue<WhatsAppJob>(records);
    const store = new SolrWhatsAppStore(records);
    const cipher = testCipher();
    await store.saveInstallation(installation(cipher));
    const served = await serve(
      webhookRoutes({
        cipher,
        logger: capturingLogger().logger,
        queue,
        store,
      }),
    );
    close = served.close;
    const post = (body: string) =>
      fetch(`${served.url}${ADDRESS}`, {
        body,
        headers: { "x-hub-signature-256": sign(body) },
        method: "POST",
      });
    const first = webhook({ messages: [message("wamid.P1")] });
    expect((await post(first)).status).toBe(200);
    expect((await post(first)).status).toBe(200);
    expect(
      (
        await post(
          webhook({
            messages: [
              message("wamid.P1"),
              message("wamid.P2", { text: { body: "Then?" }, type: "text" }),
            ],
          }),
        )
      ).status,
    ).toBe(200);
    const { docs: jobs } = await records.client.search({
      fq: ["type_s:job"],
      sort: "uid asc",
    });
    const payloads = jobs.map(
      (doc) => JSON.parse(String(doc.payload_stored)) as WhatsAppJob,
    );
    expect(
      payloads.map((payload) => payload.kind === "message" && payload.wamid),
    ).toEqual(["wamid.P1", "wamid.P2"]);
    expect(JSON.stringify(jobs)).not.toContain(ALICE_PHONE);
    const { docs: claims } = await records.client.search({
      fq: ["type_s:claim"],
      sort: "key_s asc",
    });
    expect(claims.map((doc) => doc.key_s)).toEqual([
      ...[
        `ingress:message:${wamidHash("wamid.P1")}`,
        `ingress:message:${wamidHash("wamid.P2")}`,
      ].sort(),
    ]);
    expect(JSON.stringify(claims)).not.toContain("wamid.");
    for (const [status, timestamp] of [
      ["read", "1792670403"],
      ["delivered", "1792670402"],
    ] as const)
      expect(
        (
          await post(
            webhook({ statuses: [{ id: "wamid.P9", status, timestamp }] }),
          )
        ).status,
      ).toBe(200);
    expect((await store.status("wamid.P9"))?.status).toBe("read");
  }, 30_000);
});
