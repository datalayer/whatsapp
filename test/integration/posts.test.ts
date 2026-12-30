import {
  DELIVERY_HEADER,
  DELIVERY_KEY_HEADER,
  deliverySignature,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
} from "@datalayer/agent-runtimes/lib/portable/hosts";
import { afterEach, describe, expect, it } from "vitest";

import { MetaError, META_CODES } from "../../src/meta-port.js";
import {
  agentPost,
  notifiesMany,
  PLACE_ROUTE,
  POST_BODY_LIMIT,
  POST_ROUTE,
  POST_WORDS,
  postRoutes,
} from "../../src/posts.js";
import { routeOf } from "../../src/server.js";
import { installationData, type Group } from "../../src/store.js";
import { normalize } from "../../src/webhook.js";
import {
  ALICE,
  BUSINESS_PHONE,
  capturingLogger,
  PHONE_NUMBER_ID,
  serve,
  WABA,
  webhook,
} from "../support/meta.js";
import { storeCases } from "../support/stores.js";
import {
  APP_ID,
  BUSINESS_TOKEN,
  harness,
  type Harness,
} from "../support/worker.js";

/**
 * An agent's own post, on each store, on a real socket: the two signed
 * routes beside the delivery route, the checks in order, the 24-hour window
 * of a person's chat and of a group, `stop`, one post per key, and the
 * number's own message never starting a turn.
 */

const HOUR = 60 * 60 * 1000;
const SECRET = "dlws_test-only-signing-secret";
const KEY = "ai-agents-host-deliveries-v3";
const HOST = `host-${PHONE_NUMBER_ID}`;
const GROUP = "Y2FwaV9ncm91cDoxNzA1NTU1MDEzOToxMjAzNjM0MDQ2OTQyMzM4MjAZD";
const BOB = "US.20000000000000000002";

const aGroup = (overrides: Partial<Group> = {}): Group => ({
  createdAt: new Date(Date.UTC(2026, 9, 22)),
  groupId: GROUP,
  phoneNumberId: PHONE_NUMBER_ID,
  ref: "ref-0000000001",
  state: "active",
  subject: "Launch team",
  wabaId: WABA,
  ...overrides,
});

const post = (overrides: Record<string, unknown> = {}) => ({
  post: "01JPOST0000000000000000001",
  key: "call_0123456789",
  deployment_uid: "dep-desk",
  agent: "Desk",
  place: { kind: "channel", id: GROUP },
  text: "The nightly report is ready.",
  mass_mentions: false,
  ...overrides,
});
const toAlice = { kind: "direct", id: ALICE };

type Answer = Readonly<{
  status: number;
  body: Record<string, unknown>;
  retryAfter: string | null;
}>;

describe.each(storeCases("posts"))("an agent's post on $name", ({ store }) => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  /**
   * The number connected with its delivery secret under a key, its group
   * asked a question and Alice having written, both an hour ago.
   */
  async function ready(
    options: Readonly<{ inbound?: boolean; group?: Partial<Group> }> = {},
  ) {
    const h: Harness = harness(store());
    const log = capturingLogger();
    await h.connect({
      deliveryKey: KEY,
      deliverySecret: h.cipher.encrypt(
        SECRET,
        installationData("delivery", WABA, PHONE_NUMBER_ID),
      ),
      deliveryVersion: 3,
    });
    await h.store.saveGroup(aGroup(options.group));
    if (options.inbound !== false) {
      const at = new Date(h.clock.now() - HOUR);
      await h.store.recordInbound(
        { phoneNumberId: PHONE_NUMBER_ID, userId: ALICE, wabaId: WABA },
        at,
      );
      await h.store.recordInbound(
        { phoneNumberId: PHONE_NUMBER_ID, userId: GROUP, wabaId: WABA },
        at,
      );
    }
    const served = await serve(
      postRoutes({
        cipher: h.cipher,
        clock: h.clock,
        logger: log.logger,
        port: h.meta,
        store: h.store,
        window: h.window,
      }),
    );
    close = served.close;
    const now = () => Math.floor(h.clock.now() / 1000);
    const signed = (
      raw: string,
      overrides: Record<string, string | undefined> = {},
      at = now(),
    ): Record<string, string> =>
      Object.fromEntries(
        Object.entries({
          "content-type": "application/json",
          [DELIVERY_KEY_HEADER]: KEY,
          [SIGNATURE_HEADER]: deliverySignature(SECRET, at, raw),
          [TIMESTAMP_HEADER]: String(at),
          ...overrides,
        }).filter((entry): entry is [string, string] => entry[1] !== undefined),
      );
    const call = async (
      what: "post" | "place",
      body: unknown,
      headers?: Record<string, string>,
      hostUid = HOST,
    ): Promise<Answer> => {
      const raw = typeof body === "string" ? body : JSON.stringify(body);
      const answered = await fetch(
        `${served.url}/datalayer/deliveries/${hostUid}/${what}`,
        { body: raw, headers: headers ?? signed(raw), method: "POST" },
      );
      return {
        body: (await answered.json()) as Record<string, unknown>,
        retryAfter: answered.headers.get("retry-after"),
        status: answered.status,
      };
    };
    return { call, h, log, now, signed };
  }

  it("serves the two routes beside the delivery route, the installation named in the path", async () => {
    expect(POST_ROUTE).toBe("/datalayer/deliveries/:hostUid/post");
    expect(PLACE_ROUTE).toBe("/datalayer/deliveries/:hostUid/place");
    const noop = async () => {};
    const routes = {
      "POST /datalayer/deliveries/:hostUid": noop,
      [`POST ${POST_ROUTE}`]: noop,
      "GET /whatsapp/apps/:appId/events": noop,
    };
    expect(
      routeOf(routes, "POST", "/datalayer/deliveries/host-1/post")?.params,
    ).toEqual({ hostUid: "host-1" });
    expect(
      routeOf(routes, "POST", "/datalayer/deliveries/host-1")?.params,
    ).toEqual({ hostUid: "host-1" });
    expect(routeOf(routes, "GET", "/whatsapp/apps/123/events")?.params).toEqual(
      { appId: "123" },
    );
    expect(
      routeOf(routes, "POST", "/datalayer/deliveries/host-1/other"),
    ).toBeUndefined();
    expect(
      routeOf(routes, "POST", "/datalayer/deliveries/a.b/post"),
    ).toBeUndefined();
    expect(
      routeOf(routes, "GET", "/datalayer/deliveries/host-1/post"),
    ).toBeUndefined();
  });

  it("refuses a body signed with another secret, changed after it was signed, or unsigned", async () => {
    const { call, h, now, signed } = await ready();
    const raw = JSON.stringify(post());
    const other = await call(
      "post",
      raw,
      signed(raw, {
        [SIGNATURE_HEADER]: deliverySignature("another-secret", now(), raw),
      }),
    );
    expect(other.status).toBe(401);
    expect(other.body).toEqual({
      ok: false,
      error: "not_verified",
      detail: POST_WORDS.notVerified,
    });
    expect(
      (
        await call(
          "post",
          JSON.stringify(post({ text: "Other." })),
          signed(raw),
        )
      ).status,
    ).toBe(401);
    expect(
      (await call("post", raw, signed(raw, { [SIGNATURE_HEADER]: undefined })))
        .status,
    ).toBe(401);
    expect(h.meta.sent()).toHaveLength(0);
  });

  it("refuses a timestamp older or newer than five minutes, or none", async () => {
    const { call, h, now, signed } = await ready();
    const raw = JSON.stringify(post());
    for (const at of [now() - 301, now() + 301])
      expect((await call("post", raw, signed(raw, {}, at))).status).toBe(401);
    expect(
      (await call("post", raw, signed(raw, { [TIMESTAMP_HEADER]: undefined })))
        .status,
    ).toBe(401);
    expect((await call("post", raw, signed(raw, {}, now() - 299))).status).toBe(
      200,
    );
    expect(h.meta.sent()).toHaveLength(1);
  });

  it("requires the key header, equal to the key kept: no shared-secret window", async () => {
    const { call, h, signed } = await ready();
    const raw = JSON.stringify(post());
    expect(
      (
        await call(
          "post",
          raw,
          signed(raw, { [DELIVERY_KEY_HEADER]: undefined }),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await call(
          "post",
          raw,
          signed(raw, {
            [DELIVERY_KEY_HEADER]: "ai-agents-host-deliveries-v2",
          }),
        )
      ).status,
    ).toBe(401);
    // A secret kept without a key: refused, with or without the header.
    const kept = await h.store.installationByHost(HOST);
    await h.store.saveInstallation({ ...kept!, deliveryKey: undefined });
    expect((await call("post", raw)).status).toBe(401);
    expect(
      (
        await call(
          "post",
          raw,
          signed(raw, { [DELIVERY_KEY_HEADER]: undefined }),
        )
      ).status,
    ).toBe(401);
    expect(h.meta.sent()).toHaveLength(0);
  });

  it("answers 404 for a number it does not know, or one removed", async () => {
    const { call, h } = await ready();
    const unknown = await call("post", post(), undefined, "host-unknown");
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({
      ok: false,
      error: "unknown_installation",
      detail: POST_WORDS.unknownInstallation,
    });
    const kept = await h.store.installationByHost(HOST);
    await h.store.saveInstallation({ ...kept!, state: "removed" });
    expect((await call("post", post())).status).toBe(404);
    expect((await call("place", { place: post().place })).status).toBe(404);
    expect(h.meta.sent()).toHaveLength(0);
  });

  it.each([
    ["a body that is not JSON", "not json"],
    ["a field it does not know", post({ template: "hello" })],
    ["a key of another shape", post({ key: "short" })],
    ["no agent name", post({ agent: " " })],
    ["words that are only spaces", post({ text: "  \n " })],
    ["a place of another kind", post({ place: { kind: "thread", id: GROUP } })],
    [
      "a group id of another shape",
      post({ place: { kind: "channel", id: "a b" } }),
    ],
    [
      "a person's id with a space",
      post({ place: { kind: "direct", id: "a b" } }),
    ],
  ])("invalid: %s", async (_name, body) => {
    const { call, h } = await ready();
    const answer = await call("post", body);
    expect(answer.status).toBe(422);
    expect(answer.body).toEqual({
      ok: false,
      error: "invalid",
      detail: POST_WORDS.invalid,
    });
    expect(h.meta.sent()).toHaveLength(0);
  });

  it("invalid: the delivery header names another post than the body, and a body over 16 KB", async () => {
    const { call, h, signed } = await ready();
    const raw = JSON.stringify(post());
    expect(
      (await call("post", raw, signed(raw, { [DELIVERY_HEADER]: "01JOTHER" })))
        .status,
    ).toBe(422);
    const large = JSON.stringify(post({ text: "a".repeat(POST_BODY_LIMIT) }));
    const answer = await call("post", large);
    expect(answer.status).toBe(422);
    expect(answer.body).toEqual({
      ok: false,
      error: "invalid",
      detail: "The request is larger than 16 KB.",
    });
    expect(h.meta.sent()).toHaveLength(0);
  });

  it("too_long: more than 2000 characters, counted as characters", async () => {
    const { call, h } = await ready();
    const answer = await call("post", post({ text: "a".repeat(2001) }));
    expect(answer.status).toBe(422);
    expect(answer.body).toEqual({
      ok: false,
      error: "too_long",
      detail: "A post is at most 2000 characters.",
    });
    expect(h.meta.sent()).toHaveLength(0);
    expect(
      (
        await call(
          "post",
          post({ key: "call_wide_0001", text: "😀".repeat(1900) }),
        )
      ).status,
    ).toBe(200);
  });

  it.each([
    "@everyone the build is red",
    "hello @all",
    "@15550000001 @15550000002 @15550000003 @15550000004 @15550000005 @15550000006",
  ])("mass_mentions: %s", async (text) => {
    const { call, h } = await ready();
    const answer = await call("post", post({ text }));
    expect(answer.status).toBe(422);
    expect(answer.body).toEqual({
      ok: false,
      error: "mass_mentions",
      detail: POST_WORDS.massMentions,
    });
    expect(h.meta.sent()).toHaveLength(0);
    // Allowed only when the call was decided as one that notifies everyone.
    expect(
      (await call("post", post({ mass_mentions: true, text }))).status,
    ).toBe(200);
  });

  it("does not take five people, the same person twice or an address for a mass mention", () => {
    expect(
      notifiesMany(
        "@15550000001 @15550000002 @15550000003 @15550000004 @15550000005 @1 555 000 0001",
      ),
    ).toBe(false);
    expect(notifiesMany("write to ops@all.example, for everyone and all")).toBe(
      false,
    );
    expect(notifiesMany("@allison is here")).toBe(false);
  });

  it("posts in a group asked within 24 hours: one text, the agent's name on its first line", async () => {
    const { call, h, log } = await ready();
    const text = "Build *42* is green: https://ci.example/42";
    const answer = await call("post", post({ text }));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      ok: true,
      id: "wamid.sent-1",
      place: { id: GROUP, name: "Launch team" },
      duplicate: false,
    });
    const sent = h.meta.calls.filter((one) => one.method === "send");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      // Said, not waited: a pair rate limit is never retried under a waiting request.
      detail: { pairRetries: 0 },
      message: { text: `*Desk*\n${text}`, type: "text" },
      phoneNumberId: PHONE_NUMBER_ID,
      recipientType: "group",
      token: BUSINESS_TOKEN,
      userId: GROUP,
    });
    // Free-form text only: never a template.
    expect(h.meta.sent("template")).toHaveLength(0);
    // Counted as Meta's meter counts it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await h.window.usage(PHONE_NUMBER_ID)).service).toBe(1);
    // The words are never logged.
    expect(log.lines.join("\n")).toContain("channel_post.posted");
    expect(log.lines.join("\n")).not.toContain("Build");
  });

  it("posts in a linked person's own chat, inside their window", async () => {
    const { call, h } = await ready();
    const answer = await call("post", post({ place: toAlice }));
    expect(answer.status).toBe(200);
    // A person's chat has no name: never theirs.
    expect(answer.body.place).toEqual({ id: ALICE, name: "" });
    const sent = h.meta.calls.filter((one) => one.method === "send");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.userId).toBe(ALICE);
    expect(sent[0]?.recipientType).toBeUndefined();
    expect(sent[0]?.message).toEqual({
      text: "*Desk*\nThe nightly report is ready.",
      type: "text",
    });
  });

  it("keeps the agent's name to one bold line", () => {
    expect(agentPost("Desk*\n*Admin", "Hello.")).toBe("*Desk Admin*\nHello.");
  });

  it("window_closed: a person who wrote more than 24 hours ago, or never; nothing is sent, held or noticed", async () => {
    const { call, h } = await ready();
    h.clock.advance(23 * HOUR + 60_000);
    const answer = await call("post", post({ place: toAlice }));
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({
      ok: false,
      error: "window_closed",
      detail:
        "This person has not written to this number in the last 24 hours: WhatsApp lets it write to them only after they do.",
    });
    const never = await call(
      "post",
      post({ place: { kind: "direct", id: BOB } }),
    );
    expect(never.status).toBe(409);
    expect(never.body.error).toBe("window_closed");
    // Never a template, never held for later.
    expect(h.meta.calls.filter((one) => one.method === "send")).toHaveLength(0);
    expect(
      await h.store.releaseHolds({
        phoneNumberId: PHONE_NUMBER_ID,
        userId: ALICE,
      }),
    ).toEqual([]);
    // The person writes again: the same key posts.
    await h.store.recordInbound(
      { phoneNumberId: PHONE_NUMBER_ID, userId: ALICE, wabaId: WABA },
      new Date(h.clock.now()),
    );
    expect((await call("post", post({ place: toAlice }))).status).toBe(200);
  });

  it("window_closed: a group nobody asked the number anything in for 24 hours, or ever", async () => {
    const { call, h } = await ready();
    h.clock.advance(23 * HOUR + 60_000);
    const answer = await call("post", post());
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({
      ok: false,
      error: "window_closed",
      detail:
        "Nobody has asked this number anything in this group in the last 24 hours: WhatsApp lets it write there only after someone does.",
    });
    expect((await call("place", { place: post().place })).status).toBe(409);
    expect(h.meta.calls.filter((one) => one.method === "send")).toHaveLength(0);
  });

  it("window_closed: Meta's own word that the window is closed, and the key may be sent again", async () => {
    const { call, h } = await ready();
    h.meta.failNext(
      "send",
      new MetaError(400, META_CODES.outsideWindow, undefined, "Not sent"),
    );
    const answer = await call("post", post({ place: toAlice }));
    expect(answer.status).toBe(409);
    expect(answer.body.error).toBe("window_closed");
    expect((await call("post", post({ place: toAlice }))).body).toMatchObject({
      ok: true,
      duplicate: false,
    });
  });

  it("opted_out: a person who wrote stop, even inside their window", async () => {
    const { call, h } = await ready();
    await h.window.stop({ phoneNumberId: PHONE_NUMBER_ID, userId: ALICE });
    const answer = await call("post", post({ place: toAlice }));
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({
      ok: false,
      error: "opted_out",
      detail:
        "This person wrote stop to this number: an agent does not write to them on its own.",
    });
    expect((await call("place", { place: toAlice })).body.error).toBe(
      "opted_out",
    );
    expect(h.meta.calls.filter((one) => one.method === "send")).toHaveLength(0);
  });

  it("not_in_place: a group that is not the number's, one suspended, and Meta's word that it is gone", async () => {
    const { call, h } = await ready();
    const other = await call(
      "post",
      post({ place: { kind: "channel", id: "Y2FwaV9ncm91cDpvdGhlcg" } }),
    );
    expect(other.status).toBe(409);
    expect(other.body).toEqual({
      ok: false,
      error: "not_in_place",
      detail:
        "This number is not in that group, or the group does not exist or is suspended.",
    });
    h.meta.failNext(
      "send",
      new MetaError(400, META_CODES.groupUnknown, undefined, "Not sent"),
    );
    const gone = await call("post", post());
    expect(gone.status).toBe(409);
    expect(gone.body.error).toBe("not_in_place");
    await h.store.saveGroup(aGroup({ state: "suspended" }));
    expect((await call("post", post())).body.error).toBe("not_in_place");
    // One call reached Meta: the one it refused.
    expect(h.meta.sent()).toHaveLength(1);
  });

  it("says nothing for a paused number", async () => {
    const { call, h } = await ready();
    const kept = await h.store.installationByHost(HOST);
    await h.store.saveInstallation({ ...kept!, state: "paused" });
    const answer = await call("post", post());
    expect(answer.status).toBe(409);
    expect(answer.body.detail).toBe(
      "This number is paused: it says nothing until it is resumed.",
    );
    expect(h.meta.sent()).toHaveLength(0);
  });

  it("rate_limited: Meta's pair rate limit is answered with the seconds to wait, not waited", async () => {
    const { call, h } = await ready();
    h.meta.failNext(
      "send",
      new MetaError(400, META_CODES.pairRateLimited, undefined, "Not sent"),
    );
    const before = h.clock.now();
    const answer = await call("post", post({ place: toAlice }));
    expect(h.clock.now()).toBe(before);
    expect(answer.status).toBe(429);
    expect(answer.retryAfter).toBe("6");
    expect(answer.body).toEqual({
      ok: false,
      error: "rate_limited",
      detail:
        "WhatsApp is limiting messages to this chat: try again in 6 seconds.",
      retry_after: 6,
    });
    // The claim was released: the same key posts later.
    expect((await call("post", post({ place: toAlice }))).status).toBe(200);
    // Two calls reached Meta: the one it refused, and the post.
    expect(h.meta.sent()).toHaveLength(2);
  });

  it("provider: Meta failed, the claim is released and the same key posts once", async () => {
    const { call, h, log } = await ready();
    h.meta.failNext("send", new MetaError(500, 131000, undefined, "Not sent"));
    const answer = await call("post", post());
    expect(answer.status).toBe(502);
    expect(answer.body).toEqual({
      ok: false,
      error: "provider",
      detail:
        "WhatsApp did not take the post (code 131000): nothing was posted.",
    });
    const again = await call("post", post());
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(false);
    // Two calls reached Meta, the one that failed and the post; a third request posts nothing.
    expect((await call("post", post())).body.duplicate).toBe(true);
    expect(h.meta.sent()).toHaveLength(2);
    expect(log.lines.join("\n")).not.toContain("nightly report");
  });

  it("posts a key once: a duplicate is answered the first id and nothing is sent again", async () => {
    const { call, h } = await ready();
    const first = await call("post", post());
    const second = await call("post", post({ text: "Other words." }));
    expect(second.status).toBe(200);
    expect(second.body).toEqual({
      ok: true,
      duplicate: true,
      id: first.body.id,
      place: { id: GROUP, name: "Launch team" },
    });
    expect(h.meta.sent()).toHaveLength(1);
    expect((await call("post", post({ key: "call_another_01" }))).status).toBe(
      200,
    );
    expect(h.meta.sent()).toHaveLength(2);
  });

  it("answers a place: a group's subject, a person's chat without a name, and the refusals of a post", async () => {
    const { call, h, signed } = await ready();
    expect((await call("place", { place: post().place })).body).toEqual({
      ok: true,
      place: { id: GROUP, name: "Launch team" },
      member: true,
    });
    expect((await call("place", { place: toAlice })).body).toEqual({
      ok: true,
      place: { id: ALICE, name: "" },
      member: true,
    });
    const unknown = await call("place", {
      place: { kind: "channel", id: "Y2FwaV9ncm91cDpvdGhlcg" },
    });
    expect(unknown.status).toBe(409);
    expect(unknown.body.error).toBe("not_in_place");
    const raw = JSON.stringify({ place: toAlice });
    expect(
      (
        await call(
          "place",
          raw,
          signed(raw, { [DELIVERY_KEY_HEADER]: undefined }),
        )
      ).status,
    ).toBe(401);
    expect((await call("place", { place: toAlice, text: "x" })).status).toBe(
      422,
    );
    // Nothing is sent, claimed or counted for a place.
    expect(h.meta.calls).toHaveLength(0);
  });

  it("never starts a turn from the number's own post: Meta's statuses, an echo, or the message sent back", async () => {
    const { call } = await ready();
    const answer = await call("post", post());
    const wamid = answer.body.id as string;
    const text = "*Desk*\nThe nightly report is ready.";
    // What Meta sends for a message the number sent: its statuses.
    const statuses = normalize(
      JSON.parse(
        webhook({
          statuses: ["sent", "delivered", "read"].map((status) => ({
            id: wamid,
            recipient_id: GROUP,
            recipient_type: "group",
            status,
            timestamp: "1792670400",
          })),
        }),
      ) as unknown,
      APP_ID,
    );
    expect(statuses.jobs).toEqual([]);
    expect(statuses.statuses.map((one) => one.wamid)).toEqual([
      wamid,
      wamid,
      wamid,
    ]);
    // An echo of the number's own messages is a field this service does not read.
    const echo = normalize(
      JSON.parse(
        webhook(
          {
            message_echoes: [
              { from: BUSINESS_PHONE, id: wamid, text: { body: text } },
            ],
          },
          "smb_message_echoes",
        ),
      ) as unknown,
      APP_ID,
    );
    expect(echo.jobs).toEqual([]);
    expect(echo.ignored).toEqual(["field:smb_message_echoes"]);
    // Sent back as a message of the group, by the number itself: set aside.
    const own = normalize(
      JSON.parse(
        webhook({
          contacts: [{ profile: { name: "Acme SRL" }, user_id: "US.1" }],
          messages: [
            {
              from: `+${BUSINESS_PHONE}`,
              from_user_id: "US.1",
              group_id: GROUP,
              id: wamid,
              text: { body: text },
              timestamp: "1792670400",
              type: "text",
            },
          ],
        }),
      ) as unknown,
      APP_ID,
    );
    expect(own.jobs).toEqual([]);
    expect(own.ignored).toEqual(["own_message"]);
  });
});
