import { afterEach, describe, expect, it } from "vitest";

import {
  INSTALL_PATH,
  INSTALL_WORDS,
  installRoutes,
} from "../../src/install.js";
import { MetaError, TOKEN_SCOPES } from "../../src/meta-port.js";
import { Metrics } from "../../src/observability.js";
import { removeInstallation } from "../../src/removal.js";
import { installationData } from "../../src/store.js";
import {
  eventsUrlOf,
  WEBHOOK_FIELDS,
  webhookRoutes,
  type WhatsAppJob,
} from "../../src/webhook.js";
import { TEMPLATE_NAMES, WindowKeeper } from "../../src/window.js";
import { FakeHosts } from "../support/hosts.js";
import {
  APP_SECRET,
  capturingLogger,
  message,
  PHONE_NUMBER_ID,
  serve,
  sign,
  WABA,
  webhook,
} from "../support/meta.js";
import { RecordingQueue } from "../support/queue.js";
import { storeCases } from "../support/stores.js";
import { APP_ID, FakeClock, FakeMeta, testCipher } from "../support/worker.js";

/**
 * Connecting a number with a Meta app a person brings (the one way:
 * Datalayer has none), on a real socket and each store: the token checked
 * with the app's own token (its app, valid, both permissions), the account
 * and number found from it, the app subscribed, a registered number not
 * registered again, the templates, the bind and the delivery address, every
 * secret encrypted, the app's webhook address answered, Meta's verification
 * answered on it with the verify token brought, and each webhook of the
 * address checked with that app's secret alone and read for its own
 * accounts only. Each refusal stores nothing; a reinstall replaces the old
 * installation; an app nobody brought has no address.
 */

const WEB = "https://datalayer.ai";
const APP = "https://whatsapp.datalayer.run";
/** The application's own app's secret and system user token: test values. */
// Built here, so that no secret scanner takes it for a credential.
const OWN_SECRET = `${"test".repeat(4)}${"0".repeat(16)}`;
const OWN_TOKEN = "EAAtest-only-system-user-token";
/** The webhook verify token the person chose: a test value. */
const OWN_VERIFY = `${"verify-".repeat(2)}chosen-by-the-person`;
/** The brought app's webhook address, as Meta calls it. */
const EVENTS = `/whatsapp/apps/${APP_ID}/events`;

describe.each(storeCases("install"))(
  "the install on $name",
  ({ store, records }) => {
    let close: (() => Promise<void>) | undefined;
    afterEach(async () => {
      await close?.();
      close = undefined;
    });

    const setup = async () => {
      const clock = new FakeClock();
      const meta = new FakeMeta(clock);
      const hosts = new FakeHosts();
      const cipher = testCipher();
      const kept = store();
      const queue = new RecordingQueue<WhatsAppJob>();
      const { lines, logger } = capturingLogger();
      const window = new WindowKeeper(kept, clock, new Metrics(logger));
      const served = await serve({
        ...webhookRoutes({
          cipher,
          logger,
          queue,
          store: kept,
        }),
        ...installRoutes({
          appUrl: APP,
          cipher,
          hosts,
          logger,
          port: meta,
          store: kept,
          webUrl: WEB,
          window,
        }),
      });
      close = served.close;
      const post = (
        path: string,
        body: unknown,
        origin: string | undefined = WEB,
      ) =>
        fetch(`${served.url}${path}`, {
          body: JSON.stringify(body),
          headers: {
            "content-type": "application/json",
            ...(origin ? { origin } : {}),
          },
          method: "POST",
        });
      const deliver = (body: string, secret = OWN_SECRET, app = APP_ID) =>
        fetch(`${served.url}/whatsapp/apps/${app}/events`, {
          body,
          headers: { "x-hub-signature-256": sign(body, secret) },
          method: "POST",
        });
      const verify = (token: string, app = APP_ID) =>
        fetch(
          `${served.url}/whatsapp/apps/${app}/events?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(token)}&hub.challenge=42`,
        );
      return {
        cipher,
        deliver,
        hosts,
        kept,
        lines,
        logger,
        meta,
        post,
        queue,
        served,
        verify,
        window,
      };
    };
    const request = (extra: Record<string, unknown> = {}) => ({
      app_id: APP_ID,
      app_secret: OWN_SECRET,
      bind_code: "dlhb_bind-code-1",
      privacy: "https://acme.example/privacy",
      support: "support@acme.example",
      token: OWN_TOKEN,
      verify_token: OWN_VERIFY,
      ...extra,
    });

    it("answers Meta's verification with the verify token brought with the app, once it is connected and never before", async () => {
      const { kept, post, served, verify } = await setup();
      // Nobody brought the app yet: it has no address.
      expect((await verify(OWN_VERIFY)).status).toBe(404);
      expect(await kept.installations()).toEqual([]);
      expect((await post(INSTALL_PATH, request())).status).toBe(200);
      const answered = await verify(OWN_VERIFY);
      expect(answered.status).toBe(200);
      expect(await answered.text()).toBe("42");
      expect((await verify("another-verify-token")).status).toBe(403);
      // The app's secret is not its verify token.
      expect((await verify(OWN_SECRET)).status).toBe(403);
      // Another app, and what is not an app's id: no address.
      expect((await verify(OWN_VERIFY, "2000000000000003")).status).toBe(404);
      expect((await verify(OWN_VERIFY, "not-an-app")).status).toBe(404);
      // There is no shared address, and none is handed out before the install.
      for (const path of ["/whatsapp/webhook", "/whatsapp/apps/events"])
        expect(
          (
            await fetch(
              `${served.url}${path}?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(OWN_VERIFY)}&hub.challenge=42`,
            )
          ).status,
        ).toBe(404);
      expect((await post("/whatsapp/install/webhook", {})).status).toBe(404);
    });

    it("connects a number: the token checked with the app's own, Meta's steps, the bind, the delivery address, every secret encrypted", async () => {
      const { cipher, hosts, kept, meta, post, lines } = await setup();
      const response = await post(INSTALL_PATH, request());
      expect(response.headers.get("access-control-allow-origin")).toBe(WEB);
      expect(await response.json()).toEqual({
        callback_url: `${APP}${EVENTS}`,
        connected: true,
        // The messages, the five account fields and the Groups API's four.
        fields: [...WEBHOOK_FIELDS],
        name: "Acme SRL",
      });
      expect(WEBHOOK_FIELDS).toHaveLength(10);
      expect(eventsUrlOf(`${APP}/`, APP_ID)).toBe(`${APP}${EVENTS}`);
      expect(meta.calls.map((one) => one.method)).toEqual([
        "tokenOf",
        "numbers",
        "subscribe",
        "onCloudApi",
        "register",
        "createTemplate",
        "createTemplate",
        "createTemplate",
      ]);
      expect(meta.calls[0]).toMatchObject({
        detail: APP_ID,
        token: OWN_TOKEN,
      });
      expect(
        meta.calls
          .filter((one) => one.method !== "tokenOf")
          .map((c) => c.token),
      ).toEqual(Array(7).fill(OWN_TOKEN));
      const pin = meta.calls.find((one) => one.method === "register")?.detail;
      expect(pin).toMatch(/^\d{6}$/);
      expect(hosts.binds).toEqual([
        {
          code: "dlhb_bind-code-1",
          customAppId: APP_ID,
          externalId: `${WABA}:${PHONE_NUMBER_ID}`,
          name: "Acme SRL",
          provider: "custom",
        },
      ]);
      expect(hosts.webhooks).toEqual([
        `${APP}/datalayer/deliveries/host-bound-1`,
      ]);
      const [installation] = await kept.installations();
      expect(installation).toMatchObject({
        businessName: "Acme SRL",
        hostUid: "host-bound-1",
        organizationUid: "account-1",
        phoneNumberId: PHONE_NUMBER_ID,
        privacy: "https://acme.example/privacy",
        state: "active",
        support: "support@acme.example",
        wabaId: WABA,
      });
      expect(installation?.app.appId).toBe(APP_ID);
      expect(Object.keys(installation!.app).sort()).toEqual([
        "appId",
        "appSecret",
        "verifyToken",
      ]);
      const open = (
        what: Parameters<typeof installationData>[0],
        value: unknown,
      ) =>
        cipher.decrypt(
          value as never,
          installationData(what, WABA, PHONE_NUMBER_ID),
        );
      expect(open("host-key", installation?.hostKey)).toBe("dlhk_bound-1");
      expect(open("pin", installation?.pin)).toBe(pin);
      expect(open("delivery", installation?.deliverySecret)).toBe(
        "dlws_test-only-signing-secret",
      );
      // Registered before Datalayer signs with its own key: no key kept.
      expect(installation?.deliveryKey).toBeUndefined();
      expect(installation?.deliveryVersion).toBe(1);
      expect(
        cipher.decrypt(
          installation!.app.appSecret!,
          installationData("app-secret", WABA, PHONE_NUMBER_ID),
        ),
      ).toBe(OWN_SECRET);
      expect(open("verify-token", installation?.app.verifyToken)).toBe(
        OWN_VERIFY,
      );
      expect(
        cipher.decrypt(
          installation!.businessToken!,
          installationData("business-token", WABA, PHONE_NUMBER_ID),
        ),
      ).toBe(OWN_TOKEN);
      const collection = records();
      const raw = collection
        ? JSON.stringify(
            (await collection.client.search({ fq: ["type_s:installation"] }))
              .docs,
          )
        : JSON.stringify(installation);
      for (const secret of [
        OWN_SECRET,
        OWN_TOKEN,
        OWN_VERIFY,
        "dlhk_bound-1",
        String(pin),
        "dlws_test-only",
      ])
        expect(raw).not.toContain(secret);
      expect(lines.join("\n")).not.toContain(OWN_SECRET);
      expect(lines.join("\n")).not.toContain(OWN_TOKEN);
      expect(lines.join("\n")).not.toContain(OWN_VERIFY);
      if (collection)
        expect(
          (
            await collection.find<{ app: { appId: string } }>("installation")
          ).map((one) => one.app.appId),
        ).toEqual([APP_ID]);
      expect(
        (await kept.templates(WABA)).map((one) => one.name).sort(),
      ).toEqual([...TEMPLATE_NAMES].sort());
    });

    it("stores nothing for a spent or expired bind code, and takes the app off the account", async () => {
      const { hosts, kept, meta, post } = await setup();
      hosts.spentCodes.add("dlhb_bind-code-1");
      const response = await post(INSTALL_PATH, request());
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: INSTALL_WORDS.bind });
      expect(await kept.installations()).toEqual([]);
      expect(await kept.templates(WABA)).toEqual([]);
      expect(meta.calls.at(-1)).toMatchObject({
        detail: WABA,
        method: "unsubscribe",
        token: OWN_TOKEN,
      });
      expect(hosts.webhooks).toEqual([]);
    });

    it("stores nothing when Meta refuses a step", async () => {
      const { hosts, kept, meta, post } = await setup();
      meta.failNext("register", new MetaError(400, 133016, undefined, "x"));
      expect(await (await post(INSTALL_PATH, request())).json()).toEqual({
        error: INSTALL_WORDS.meta,
      });
      meta.failNext("numbers", new MetaError(500, 1, undefined, "x"));
      expect(await (await post(INSTALL_PATH, request())).json()).toEqual({
        error: INSTALL_WORDS.meta,
      });
      expect(hosts.binds).toEqual([]);
      expect(await kept.installations()).toEqual([]);
    });

    it("replaces the old installation when the same number is connected again, and reconnects a removed one", async () => {
      const { hosts, kept, post } = await setup();
      expect((await post(INSTALL_PATH, request())).status).toBe(200);
      expect(
        (await post(INSTALL_PATH, request({ bind_code: "dlhb_bind-code-2" })))
          .status,
      ).toBe(200);
      const all = await kept.installations();
      expect(all).toHaveLength(1);
      expect(all[0]?.hostUid).toBe("host-bound-2");
      // The first one ends at Datalayer.
      expect(hosts.uninstalledKeys).toEqual(["dlhk_bound-1"]);
      await kept.removeInstallation(WABA, PHONE_NUMBER_ID, new Date());
      expect((await kept.installations())[0]?.businessToken).toBeUndefined();
      expect(
        (await post(INSTALL_PATH, request({ bind_code: "dlhb_bind-code-3" })))
          .status,
      ).toBe(200);
      const [again] = await kept.installations();
      expect(again?.state).toBe("active");
      expect(again?.businessToken).toBeDefined();
      expect(again?.removedAt).toBeUndefined();
      expect(again?.app.verifyToken).toBeDefined();
    });

    it("answers the card's preflight from its origin only, and refuses a connection without an https privacy page", async () => {
      const { kept, meta, post, served } = await setup();
      for (const path of [INSTALL_PATH]) {
        const preflight = await fetch(`${served.url}${path}`, {
          headers: { origin: WEB },
          method: "OPTIONS",
        });
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get("access-control-allow-methods")).toBe(
          "POST",
        );
        const elsewhere = await fetch(`${served.url}${path}`, {
          headers: { origin: "https://evil.example" },
          method: "OPTIONS",
        });
        expect(elsewhere.status).toBe(403);
        expect(elsewhere.headers.get("access-control-allow-origin")).toBeNull();
      }
      const { privacy: _privacy, ...without } = request();
      void _privacy;
      expect((await post(INSTALL_PATH, without)).status).toBe(400);
      for (const privacy of [
        "http://acme.example/privacy",
        "acme.example/privacy",
        "https://localhost/privacy",
      ])
        expect((await post(INSTALL_PATH, request({ privacy }))).status).toBe(
          400,
        );
      // Embedded Signup's request is not one this service takes any more.
      expect(
        (
          await post(INSTALL_PATH, {
            bind_code: "dlhb_bind-code-1",
            code: "signup-code",
            phone_number_id: PHONE_NUMBER_ID,
            privacy: "https://acme.example/privacy",
            support: "support@acme.example",
            waba_id: WABA,
          })
        ).status,
      ).toBe(400);
      expect(meta.calls).toEqual([]);
      expect(await kept.installations()).toEqual([]);
    });

    it("does not register a number on the Cloud API already, and keeps the PIN only when given", async () => {
      const { kept, meta, post } = await setup();
      meta.registered = true;
      expect((await post(INSTALL_PATH, request())).status).toBe(200);
      expect(meta.calls.some((one) => one.method === "register")).toBe(false);
      expect((await kept.installations())[0]?.pin).toBeUndefined();
      meta.registered = false;
      expect(
        (
          await post(
            INSTALL_PATH,
            request({ bind_code: "dlhb_bind-code-2", pin: "246813" }),
          )
        ).status,
      ).toBe(200);
      expect(meta.calls.find((one) => one.method === "register")?.detail).toBe(
        "246813",
      );
    });

    it("says a PIN Meta refuses, and keeps nothing", async () => {
      const { hosts, kept, lines, meta, post } = await setup();
      meta.failNext("register", new MetaError(400, 133005, undefined, "x"));
      expect(await (await post(INSTALL_PATH, request())).json()).toEqual({
        error: INSTALL_WORDS.pinMismatch,
      });
      expect(hosts.binds).toEqual([]);
      expect(await kept.installations()).toEqual([]);
      expect(lines.join("\n")).toContain('"meta_error":133005');
    });

    it("refuses an app Meta does not know, a token of another app, an invalid one, one without both permissions", async () => {
      const { kept, meta, post } = await setup();
      const said = async () =>
        (await (await post(INSTALL_PATH, request())).json()) as {
          error?: string;
        };
      meta.failNext("tokenOf", new MetaError(400, 101, undefined, "x"));
      expect((await said()).error).toBe(INSTALL_WORDS.appRefused);
      meta.tokenGrant = { ...meta.tokenGrant, appId: "3000000000000003" };
      expect((await said()).error).toBe(INSTALL_WORDS.tokenNotTheApp);
      meta.tokenGrant = { ...meta.tokenGrant, appId: APP_ID, valid: false };
      expect((await said()).error).toBe(INSTALL_WORDS.tokenInvalid);
      meta.tokenGrant = {
        ...meta.tokenGrant,
        scopes: [TOKEN_SCOPES[0]],
        valid: true,
      };
      expect((await said()).error).toBe(INSTALL_WORDS.tokenPermissions);
      meta.tokenGrant = {
        ...meta.tokenGrant,
        accounts: [],
        scopes: [...TOKEN_SCOPES],
      };
      expect((await said()).error).toBe(INSTALL_WORDS.noAccount);
      expect(meta.calls.some((one) => one.method === "subscribe")).toBe(false);
      expect(await kept.installations()).toEqual([]);
    });

    it("takes the account the card names when the token's grant names none, and refuses one it does not reach", async () => {
      const { kept, meta, post } = await setup();
      // A system user's grant over every account assigned to it names none.
      meta.tokenGrant = { ...meta.tokenGrant, accounts: [] };
      expect(await (await post(INSTALL_PATH, request())).json()).toEqual({
        error: INSTALL_WORDS.noAccount,
      });
      // An account Meta refuses to this token is said as not reached.
      meta.failNext("numbers", new MetaError(403, 200, undefined, "x"));
      expect(
        await (await post(INSTALL_PATH, request({ waba_id: WABA }))).json(),
      ).toEqual({ error: INSTALL_WORDS.notTheAccount });
      expect(await kept.installations()).toEqual([]);
      // Named on the card, it is the one: listing its numbers proves the token reaches it.
      const connected = (await (
        await post(INSTALL_PATH, request({ waba_id: WABA }))
      ).json()) as { connected?: boolean };
      expect(connected.connected).toBe(true);
      expect((await kept.installations()).map((one) => one.wabaId)).toEqual([
        WABA,
      ]);
    });

    it("refuses an account the card names outside the accounts the token's grant names", async () => {
      const { kept, meta, post } = await setup();
      meta.tokenGrant = { ...meta.tokenGrant, accounts: [WABA] };
      expect(
        await (
          await post(INSTALL_PATH, request({ waba_id: "8000000000000008" }))
        ).json(),
      ).toEqual({ error: INSTALL_WORDS.notTheAccount });
      expect(meta.calls.some((one) => one.method === "numbers")).toBe(false);
      expect(await kept.installations()).toEqual([]);
    });

    it("finds the number across the token's accounts, or asks which", async () => {
      const { kept, meta, post } = await setup();
      meta.tokenGrant = { ...meta.tokenGrant, accounts: [WABA, "777"] };
      expect(await (await post(INSTALL_PATH, request())).json()).toEqual({
        error: INSTALL_WORDS.whichNumber,
      });
      expect(
        await (
          await post(INSTALL_PATH, request({ phone_number_id: "999" }))
        ).json(),
      ).toEqual({ error: INSTALL_WORDS.notTheNumber });
      expect(await kept.installations()).toEqual([]);
      meta.tokenGrant = { ...meta.tokenGrant, accounts: [WABA] };
      expect(
        (
          await post(
            INSTALL_PATH,
            request({ phone_number_id: PHONE_NUMBER_ID }),
          )
        ).status,
      ).toBe(200);
    });

    it("refuses a number Meta gives no name: its sentences would have none to say", async () => {
      const { kept, meta, post } = await setup();
      meta.numbersOf = [{ id: PHONE_NUMBER_ID, verifiedName: "" }];
      expect(await (await post(INSTALL_PATH, request())).json()).toEqual({
        error: INSTALL_WORDS.noName,
      });
      expect(meta.calls.some((one) => one.method === "subscribe")).toBe(false);
      expect(await kept.installations()).toEqual([]);
    });

    it("connects a second number with the same app at the same address, each number's secrets its own", async () => {
      const { cipher, deliver, kept, meta, post, queue, verify } =
        await setup();
      expect((await post(INSTALL_PATH, request())).status).toBe(200);
      meta.numbersOf = [{ id: "555", verifiedName: "Acme SRL" }];
      const second = await post(
        INSTALL_PATH,
        request({
          bind_code: "dlhb_bind-code-2",
          verify_token: "another-verify-token",
        }),
      );
      expect(await second.json()).toMatchObject({
        callback_url: `${APP}${EVENTS}`,
        connected: true,
      });
      const all = await kept.installationsByApp(APP_ID);
      expect(all.map((one) => one.phoneNumberId).sort()).toEqual(
        ["555", PHONE_NUMBER_ID].sort(),
      );
      // Each number's copy of the app's secret opens with its own number only.
      for (const one of all)
        expect(
          cipher.decrypt(
            one.app.appSecret!,
            installationData("app-secret", one.wabaId, one.phoneNumberId),
          ),
        ).toBe(OWN_SECRET);
      expect(await kept.installationsByApp("2000000000000003")).toEqual([]);
      // Either number's verify token verifies the app's one address.
      expect((await verify(OWN_VERIFY)).status).toBe(200);
      expect((await verify("another-verify-token")).status).toBe(200);
      expect((await verify("a-third-verify-token")).status).toBe(403);
      const body = webhook({ messages: [message("wamid.S1")] });
      expect((await deliver(body)).status).toBe(200);
      expect(queue.items).toHaveLength(1);
    });

    it("refuses a post from elsewhere and a malformed request", async () => {
      const { kept, post } = await setup();
      expect(
        (await post(INSTALL_PATH, request(), "https://evil.example")).status,
      ).toBe(403);
      expect((await post(INSTALL_PATH, request({ extra: 1 }))).status).toBe(
        400,
      );
      // A verify token is brought: none, a short one, one with a space.
      for (const verify_token of [undefined, "short", "with a space in it"])
        expect(
          (await post(INSTALL_PATH, request({ verify_token }))).status,
        ).toBe(400);
      expect(await kept.installations()).toEqual([]);
    });

    it("reads the address's webhooks with the app's own secret only, for its own account only", async () => {
      const { deliver, lines, post, queue } = await setup();
      const body = webhook({ messages: [message("wamid.O1")] });
      // Not connected yet: the app has no address.
      expect((await deliver(body)).status).toBe(404);
      expect((await post(INSTALL_PATH, request())).status).toBe(200);
      expect((await deliver(body, APP_SECRET)).status).toBe(401);
      expect((await deliver(body, "another-app-secret")).status).toBe(401);
      expect(queue.items).toEqual([]);
      expect((await deliver(body)).status).toBe(200);
      expect(queue.items.map((one) => one.key)).toHaveLength(1);
      // Another account's entry, signed by this app: set aside.
      const foreign = body.replace(`"id":"${WABA}"`, '"id":"888"');
      expect((await deliver(foreign)).status).toBe(200);
      expect(queue.items).toHaveLength(1);
      expect(lines.join("\n")).toContain("webhook.foreign_account");
    });

    it("ends the address and leaves the app's subscription when the number is removed", async () => {
      const { cipher, deliver, hosts, kept, logger, meta, post } =
        await setup();
      expect((await post(INSTALL_PATH, request())).status).toBe(200);
      const [installation] = await kept.installations();
      expect(
        await removeInstallation(
          {
            cipher,
            hosts,
            logger,
            now: () => Date.now(),
            port: meta,
            store: kept,
          },
          installation!,
          "host-key-refused",
        ),
      ).toBe(true);
      expect(meta.calls.at(-1)).toMatchObject({
        detail: WABA,
        method: "unsubscribe",
        token: OWN_TOKEN,
      });
      const [removed] = await kept.installations();
      expect(removed?.app).toEqual({ appId: APP_ID });
      const body = webhook({ messages: [message("wamid.O2")] });
      expect((await deliver(body)).status).toBe(404);
      // The app may be brought again.
      expect(
        (await post(INSTALL_PATH, request({ bind_code: "dlhb_bind-code-2" })))
          .status,
      ).toBe(200);
    });
  },
);
