import type {
  Logger,
  SecretCipher,
  WorkQueue,
} from "@datalayer/agent-runtimes/lib/portable/hosts";
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

import { GROUP_ID } from "./domain.js";
import { PHONE_FIELDS } from "./observability.js";
import type { Routes } from "./server.js";
import {
  type Installation,
  installationData,
  MESSAGE_STATUSES,
  type MessageStatus,
  type StatusUpdate,
  type WhatsAppStore,
  wamidHash,
} from "./store.js";
import {
  BodyTooLargeError,
  rawBodyOf,
  sameSecret,
  signedByMeta,
} from "./verify.js";

/**
 * Meta's webhooks for the numbers this service answers on. Datalayer has no
 * Meta app, number or token: every app is one a person brings for an agent,
 * registered with `POST /whatsapp/install` and pointed at its own address,
 * `/whatsapp/apps/<app id>/events` (there is no shared address):
 *
 * - `GET /whatsapp/apps/<app id>/events`: Meta's endpoint verification,
 *   answered its `hub.challenge` when `hub.verify_token` is the verify token
 *   the person brought with the app (kept encrypted with its installation);
 *   404 for an app no kept installation has, 403 otherwise. The app is
 *   registered first, its address saved in Meta's console after.
 * - `POST /whatsapp/apps/<app id>/events`: 404 for an app no kept
 *   installation has, before anything is read; the raw body read up to 3 MB
 *   (413 past it), its `X-Hub-Signature-256` checked with that app's own
 *   secret alone (401 for any other); then only the entries of the business
 *   accounts the app's own installations hold are read, so that an app
 *   speaks for its own accounts and no other, and every change normalized:
 *   each message claimed by its wamid and enqueued with its claim in one
 *   transaction, each status kept as the message's furthest, each account
 *   event claimed by its content and the app it came through; answered 200
 *   at once. A duplicate (Meta retries for days, says its retries may
 *   duplicate, and every app subscribed to a business account gets its
 *   webhooks) claims nothing and is answered 200. Anything not persisted
 *   answers 500, so that Meta tries again; what was persisted before is
 *   claimed already, and stays once.
 *
 * One app may hold several numbers: its installations are read in one
 * lookup by the app's id, each keeping the app's secret and verify token
 * under its own encryption.
 *
 * The ingress never calls Meta or Datalayer: the worker does. It drops every
 * phone number Meta sends (the sender's, a contact's, a status's recipient)
 * before anything is kept: a person is their business-scoped user id
 * (BSUID). The BSUID's field names are Meta's (`from_user_id` on a message,
 * `user_id` on a contact, `recipient_user_id` on a status), as read in Meta's
 * reference before the first deploy.
 */

/** Where Meta sends a brought app's webhooks, and verifies the address. */
export const EVENTS_ROUTE = "/whatsapp/apps/:appId/events";

/** The webhook address of one brought app, as the install answers it. */
export const eventsUrlOf = (appUrl: string, appId: string): string =>
  `${appUrl.replace(/\/+$/, "")}/whatsapp/apps/${encodeURIComponent(appId)}/events`;

/** A Meta app's id: never anything else is read as one. */
export const META_APP_ID = /^\d{1,32}$/;

/** What a person's message becomes in the queue: no phone number, ever. */
export type MessageJob = Readonly<{
  kind: "message";
  wabaId: string;
  phoneNumberId: string;
  /** The person's business-scoped user id (BSUID): who wrote. */
  userId: string;
  wamid: string;
  /** When Meta says it was sent, ISO 8601. */
  at: string;
  /** Meta's message type: `text`, `audio`, `interactive`, `button`, `image`… */
  type: string;
  /** The name the person gave WhatsApp, when Meta sends it. */
  profileName?: string;
  /** What they wrote: a text's body, a quick-reply button's text. */
  text?: string;
  /** A pressed button or a picked row: its id and title. */
  reply?: Readonly<{ id: string; title: string }>;
  /** A voice note, an audio, an image, a video, a document or a sticker: Meta's media id. */
  media?: Readonly<{
    id: string;
    mimeType?: string;
    voice?: boolean;
    caption?: string;
    filename?: string;
  }>;
  /** A reaction to one of the number's messages. */
  reaction?: Readonly<{ wamid: string; emoji: string }>;
  /** The message this one answers, when the person replied to one. */
  replyTo?: string;
  /** A system message: its type, and the person's new BSUID when Meta gives one. */
  system?: Readonly<{ type: string; newUserId?: string }>;
  /** A message written in a group the number created: the group's id. */
  groupId?: string;
  /**
   * In a group: whether the message @-mentions the number (its text names
   * the number's own display number after `@`). The number is not kept.
   */
  mentioned?: boolean;
}>;

/** An event about the business's account, number or templates, for the worker. */
export type AccountJob = Readonly<{
  kind: "account";
  field: string;
  wabaId: string;
  /** The Meta app whose address it came to: an access it ends is that app's. */
  appId: string;
  value: unknown;
}>;

/**
 * What happened to the number's groups (`group_lifecycle_update`,
 * `group_status_update`, `group_participants_update`,
 * `group_settings_update`): each event's type, its group and request, and
 * whether Meta refused it; never a participant, never an invite link.
 */
export type GroupEvent = Readonly<{
  type: string;
  groupId?: string;
  requestId?: string;
  subject?: string;
  /** Meta refused the request (a creation or a deletion that failed): its code. */
  errorCode?: number;
  failed: boolean;
  /** How many people joined or left, for a participants event. */
  participants?: number;
}>;
export type GroupJob = Readonly<{
  kind: "group";
  field: string;
  wabaId: string;
  phoneNumberId: string;
  events: readonly GroupEvent[];
}>;

export type WhatsAppJob = MessageJob | AccountJob | GroupJob;

/** The account fields the worker is handed; every other field is ignored. */
export const ACCOUNT_FIELDS = [
  "account_alerts",
  "account_update",
  "message_template_status_update",
  "phone_number_quality_update",
  "template_category_update",
] as const;

/** The Groups API's fields (read 25 October 2026): its groups' events. */
export const GROUP_FIELDS = [
  "group_lifecycle_update",
  "group_participants_update",
  "group_settings_update",
  "group_status_update",
] as const;

/**
 * The webhook fields each application's own Meta app subscribes: the
 * messages and their statuses, the account's events, and its groups'.
 */
export const WEBHOOK_FIELDS = [
  "messages",
  ...ACCOUNT_FIELDS,
  ...GROUP_FIELDS,
] as const;

const id = z.string().min(1).max(512);
const media = z
  .object({
    id,
    mime_type: z.string().optional(),
    voice: z.boolean().optional(),
    caption: z.string().optional(),
    filename: z.string().optional(),
  })
  .loose();
const messageSchema = z
  .object({
    id,
    timestamp: z.string().regex(/^\d{1,12}$/),
    type: z.string().min(1).max(64),
    from_user_id: z.string().optional(),
    from: z.string().optional(),
    text: z.object({ body: z.string() }).loose().optional(),
    button: z
      .object({ payload: z.string().optional(), text: z.string() })
      .loose()
      .optional(),
    interactive: z
      .object({
        type: z.string(),
        button_reply: z.object({ id, title: z.string() }).loose().optional(),
        list_reply: z.object({ id, title: z.string() }).loose().optional(),
      })
      .loose()
      .optional(),
    audio: media.optional(),
    document: media.optional(),
    image: media.optional(),
    sticker: media.optional(),
    video: media.optional(),
    reaction: z
      .object({ message_id: id, emoji: z.string().optional() })
      .loose()
      .optional(),
    context: z.object({ id: id.optional() }).loose().optional(),
    group_id: z.string().optional(),
    system: z
      .object({
        type: z.string(),
        user_id: z.string().optional(),
        new_user_id: z.string().optional(),
      })
      .loose()
      .optional(),
  })
  .loose();
const statusSchema = z
  .object({
    id,
    status: z.string(),
    timestamp: z.string().regex(/^\d{1,12}$/),
    errors: z.array(z.object({ code: z.number().int() }).loose()).optional(),
  })
  .loose();
const messagesValueSchema = z
  .object({
    metadata: z
      .object({
        phone_number_id: id,
        display_phone_number: z.string().optional(),
      })
      .loose(),
    contacts: z
      .array(
        z
          .object({
            wa_id: z.string().optional(),
            user_id: z.string().optional(),
            profile: z
              .object({ name: z.string().optional() })
              .loose()
              .optional(),
          })
          .loose(),
      )
      .optional(),
    messages: z.array(messageSchema).optional(),
    statuses: z.array(statusSchema).optional(),
  })
  .loose();
const webhookSchema = z
  .object({
    object: z.literal("whatsapp_business_account"),
    entry: z.array(
      z
        .object({
          id,
          changes: z.array(
            z.object({ field: z.string(), value: z.unknown() }).loose(),
          ),
        })
        .loose(),
    ),
  })
  .loose();

const groupsValueSchema = z
  .object({
    metadata: z.object({ phone_number_id: id }).loose(),
    groups: z
      .array(
        z
          .object({
            type: z.string().max(64),
            group_id: z.string().optional(),
            request_id: z.string().optional(),
            subject: z.string().optional(),
            errors: z.array(z.object({ code: z.unknown() }).loose()).optional(),
            added_participants: z.array(z.unknown()).optional(),
            removed_participants: z.array(z.unknown()).optional(),
          })
          .loose(),
      )
      .optional(),
  })
  .loose();

/** One group event, without any person in it, nor the invite link. */
function groupEventOf(
  one: NonNullable<z.infer<typeof groupsValueSchema>["groups"]>[number],
): GroupEvent {
  const code = Number(one.errors?.[0]?.code);
  const participants =
    (one.added_participants?.length ?? 0) +
    (one.removed_participants?.length ?? 0);
  return {
    failed: Boolean(one.errors?.length),
    type: one.type,
    ...(one.group_id && GROUP_ID.test(one.group_id)
      ? { groupId: one.group_id }
      : {}),
    ...(one.request_id ? { requestId: one.request_id.slice(0, 256) } : {}),
    ...(one.subject ? { subject: one.subject.slice(0, 128) } : {}),
    ...(Number.isInteger(code) ? { errorCode: code } : {}),
    ...(participants ? { participants } : {}),
  };
}

/** What one webhook carries, normalized: what to claim, what to keep, what was set aside. */
export type Normalized = {
  jobs: { job: WhatsAppJob; key: string }[];
  statuses: StatusUpdate[];
  ignored: string[];
};

/** A copy of an account event's value without any phone number field. */
export function withoutPhoneNumbers(value: unknown, depth = 0): unknown {
  if (depth > 8) return undefined;
  if (Array.isArray(value))
    return value.map((one) => withoutPhoneNumbers(one, depth + 1));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([name]) => !PHONE_FIELDS.has(name))
        .map(([name, one]) => [name, withoutPhoneNumbers(one, depth + 1)]),
    );
  return value;
}

const isoOf = (seconds: string): string =>
  new Date(Number(seconds) * 1000).toISOString();

const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

/** Whether a group message's text @-mentions the number, by its own display number. */
export function mentions(
  text: string | undefined,
  displayNumber?: string,
): boolean {
  const digits = (displayNumber ?? "").replace(/\D/g, "");
  if (!text || digits.length < 6) return false;
  return (
    text.replace(/[\s\u2066-\u2069]/g, "").includes(`@${digits}`) ||
    text.replace(/[\s\u2066-\u2069]/g, "").includes(`@+${digits}`)
  );
}

/** Whether a message's sender is the business number itself, by its display number. */
export function ownMessage(from?: string, displayNumber?: string): boolean {
  const own = (displayNumber ?? "").replace(/\D/g, "");
  return own.length >= 6 && (from ?? "").replace(/\D/g, "") === own;
}

function messageJob(
  wabaId: string,
  phoneNumberId: string,
  message: z.infer<typeof messageSchema>,
  contacts: z.infer<typeof messagesValueSchema>["contacts"],
  displayNumber?: string,
): MessageJob | undefined {
  // The sender's contact: the one Meta names by the same wa_id, else the only one.
  const contact =
    contacts?.find((one) => one.wa_id && one.wa_id === message.from) ??
    (contacts?.length === 1 ? contacts[0] : undefined);
  const userId = message.from_user_id ?? contact?.user_id;
  if (!userId) return undefined;
  const reply =
    message.interactive?.button_reply ??
    message.interactive?.list_reply ??
    (message.button
      ? {
          id: message.button.payload ?? message.button.text,
          title: message.button.text,
        }
      : undefined);
  const mediaOf =
    message.audio ??
    message.image ??
    message.video ??
    message.document ??
    message.sticker;
  const text = message.text?.body ?? message.button?.text;
  const name = contact?.profile?.name;
  const groupId =
    message.group_id && GROUP_ID.test(message.group_id)
      ? message.group_id
      : undefined;
  return {
    kind: "message",
    wabaId,
    phoneNumberId,
    userId,
    wamid: message.id,
    at: isoOf(message.timestamp),
    type: message.type,
    ...(name ? { profileName: name } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(reply ? { reply: { id: reply.id, title: reply.title } } : {}),
    ...(mediaOf
      ? {
          media: {
            id: mediaOf.id,
            ...(mediaOf.mime_type ? { mimeType: mediaOf.mime_type } : {}),
            ...(mediaOf.voice !== undefined ? { voice: mediaOf.voice } : {}),
            ...(mediaOf.caption ? { caption: mediaOf.caption } : {}),
            ...(mediaOf.filename ? { filename: mediaOf.filename } : {}),
          },
        }
      : {}),
    ...(message.reaction
      ? {
          reaction: {
            wamid: message.reaction.message_id,
            emoji: message.reaction.emoji ?? "",
          },
        }
      : {}),
    ...(message.context?.id ? { replyTo: message.context.id } : {}),
    ...(groupId
      ? {
          groupId,
          mentioned: mentions(text ?? mediaOf?.caption, displayNumber),
        }
      : {}),
    ...(message.system
      ? {
          system: {
            type: message.system.type,
            ...((message.system.new_user_id ?? message.system.user_id)
              ? {
                  newUserId: (message.system.new_user_id ??
                    message.system.user_id) as string,
                }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * A webhook's body, normalized: each message a job keyed by its wamid, each
 * status an update, each account event a job keyed by its content; `calls`
 * and fields this service does not subscribe to set aside. Throws on a body
 * that is not Meta's webhook shape.
 */
export function normalize(body: unknown, appId: string): Normalized {
  const parsed = webhookSchema.parse(body);
  const out: Normalized = { ignored: [], jobs: [], statuses: [] };
  for (const entry of parsed.entry) {
    const wabaId = entry.id;
    for (const change of entry.changes) {
      if (change.field === "messages") {
        const value = messagesValueSchema.parse(change.value);
        const phoneNumberId = value.metadata.phone_number_id;
        for (const message of value.messages ?? []) {
          // The number's own words (an agent's post, an answer) never start
          // a turn: Meta reports them as statuses; one sent back as a
          // message, by the number itself, is set aside.
          if (ownMessage(message.from, value.metadata.display_phone_number)) {
            out.ignored.push("own_message");
            continue;
          }
          const job = messageJob(
            wabaId,
            phoneNumberId,
            message,
            value.contacts,
            value.metadata.display_phone_number,
          );
          // Claimed by the id's hash: the id may embed a phone number.
          if (job)
            out.jobs.push({ job, key: `message:${wamidHash(job.wamid)}` });
          else out.ignored.push("message_without_user_id");
        }
        for (const status of value.statuses ?? []) {
          if (
            !(MESSAGE_STATUSES as readonly string[]).includes(status.status)
          ) {
            out.ignored.push(`status:${status.status}`);
            continue;
          }
          const code = status.errors?.[0]?.code;
          out.statuses.push({
            at: new Date(Number(status.timestamp) * 1000),
            phoneNumberId,
            status: status.status as MessageStatus,
            wamid: status.id,
            ...(code !== undefined ? { errorCode: code } : {}),
          });
        }
      } else if ((GROUP_FIELDS as readonly string[]).includes(change.field)) {
        const value = groupsValueSchema.parse(change.value);
        const events = (value.groups ?? []).map(groupEventOf);
        const job: GroupJob = {
          events,
          field: change.field,
          kind: "group",
          phoneNumberId: value.metadata.phone_number_id,
          wabaId,
        };
        out.jobs.push({
          job,
          key: `group:${sha256(JSON.stringify([wabaId, job.phoneNumberId, change.field, value.groups ?? []]))}`,
        });
      } else if ((ACCOUNT_FIELDS as readonly string[]).includes(change.field)) {
        const value = withoutPhoneNumbers(change.value);
        out.jobs.push({
          job: { kind: "account", field: change.field, value, wabaId, appId },
          key: `account:${sha256(JSON.stringify([appId, wabaId, change.field, value]))}`,
        });
      } else out.ignored.push(`field:${change.field}`);
    }
  }
  return out;
}

export type WebhookDependencies = Readonly<{
  /** What opens an installation's app secret and verify token. */
  cipher: Pick<SecretCipher, "decrypt">;
  queue: Pick<WorkQueue<WhatsAppJob>, "enqueue">;
  store: WhatsAppStore;
  logger: Logger;
}>;

/**
 * The kept installations of the app a request on
 * `/whatsapp/apps/:appId/events` names: none for anything that is not a
 * Meta app's id, an unknown app, or one whose numbers were all removed.
 */
async function installationsOf(
  dependencies: WebhookDependencies,
  request: IncomingMessage,
): Promise<{ appId: string; installations: Installation[] } | undefined> {
  const appId = (
    request as IncomingMessage & { params?: Record<string, string> }
  ).params?.appId;
  if (!appId || !META_APP_ID.test(appId)) return undefined;
  const installations = (
    await dependencies.store.installationsByApp(appId)
  ).filter((one) => one.state !== "removed");
  return installations.length ? { appId, installations } : undefined;
}

/** `GET` and `POST /whatsapp/apps/<app id>/events`: each brought app's own address. */
export function webhookRoutes(dependencies: WebhookDependencies): Routes {
  return {
    [`GET ${EVENTS_ROUTE}`]: async (request, response) => {
      const app = await installationsOf(dependencies, request);
      if (!app) {
        dependencies.logger.warn("webhook.unknown_app", {});
        return notFound(response);
      }
      const verifyTokens = app.installations.flatMap((one) =>
        one.app.verifyToken
          ? [
              dependencies.cipher.decrypt(
                one.app.verifyToken,
                installationData("verify-token", one.wabaId, one.phoneNumberId),
              ),
            ]
          : [],
      );
      verification(dependencies, request, response, verifyTokens);
    },
    [`POST ${EVENTS_ROUTE}`]: async (request, response) => {
      const app = await installationsOf(dependencies, request);
      const appSecrets = new Set(
        (app?.installations ?? []).flatMap((one) =>
          one.app.appSecret
            ? [
                dependencies.cipher.decrypt(
                  one.app.appSecret,
                  installationData("app-secret", one.wabaId, one.phoneNumberId),
                ),
              ]
            : [],
        ),
      );
      if (!app || !appSecrets.size) {
        dependencies.logger.warn("webhook.unknown_app", {});
        request.resume();
        return notFound(response);
      }
      await receive(dependencies, request, response, {
        appId: app.appId,
        appSecrets: [...appSecrets],
        wabaIds: new Set(app.installations.map((one) => one.wabaId)),
      });
    },
  };
}

function notFound(response: ServerResponse): void {
  response.writeHead(404);
  response.end();
}

function verification(
  dependencies: WebhookDependencies,
  request: IncomingMessage,
  response: ServerResponse,
  /** The verify tokens brought with the app: one per number, often the same. */
  verifyTokens: readonly string[],
): void {
  const query = new URL(request.url ?? "/", "http://localhost").searchParams;
  const challenge = query.get("hub.challenge") ?? "";
  const given = query.get("hub.verify_token") ?? "";
  if (
    query.get("hub.mode") === "subscribe" &&
    verifyTokens.some((one) => sameSecret(given, one)) &&
    /^[\x21-\x7e]{1,256}$/.test(challenge)
  ) {
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    response.end(challenge);
    return;
  }
  dependencies.logger.warn("webhook.verification_refused", {});
  response.writeHead(403);
  response.end();
}

/**
 * A body's entries of an app's own business accounts only: what a brought
 * app may speak for. The rest is set aside, counted by the caller.
 */
export function onlyAccounts(
  body: unknown,
  wabaIds: ReadonlySet<string>,
): { body: unknown; foreign: number } {
  if (!body || typeof body !== "object") return { body, foreign: 0 };
  const entries = (body as { entry?: unknown }).entry;
  if (!Array.isArray(entries)) return { body, foreign: 0 };
  const kept = entries.filter(
    (one: unknown) =>
      !!one &&
      typeof one === "object" &&
      wabaIds.has((one as { id?: unknown }).id as string),
  );
  return {
    body: { ...body, entry: kept },
    foreign: entries.length - kept.length,
  };
}

async function receive(
  dependencies: WebhookDependencies,
  request: IncomingMessage,
  response: ServerResponse,
  /** The brought app, and its accounts: only those accounts' entries are read. */
  through: Readonly<{
    appId: string;
    /** The app's secret as each of its installations keeps it: one, unless rotated between two. */
    appSecrets: readonly string[];
    wabaIds: ReadonlySet<string>;
  }>,
): Promise<void> {
  const send = (status: number) => {
    response.writeHead(status);
    response.end();
  };
  let rawBody: Buffer;
  try {
    rawBody = await rawBodyOf(request);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      // Kept no further: the rest drains, and the connection closes after the answer.
      response.writeHead(413, { connection: "close" });
      response.end();
      request.resume();
      return;
    }
    throw error;
  }
  if (!through.appSecrets.some((one) => signedByMeta(request, rawBody, one))) {
    dependencies.logger.warn("webhook.unsigned", { size: rawBody.length });
    return send(401);
  }
  let normalized: Normalized;
  try {
    const only = onlyAccounts(
      JSON.parse(rawBody.toString("utf8")) as unknown,
      through.wabaIds,
    );
    if (only.foreign)
      dependencies.logger.warn("webhook.foreign_account", {
        entries: only.foreign,
      });
    normalized = normalize(only.body, through.appId);
  } catch {
    dependencies.logger.error("webhook.malformed", { size: rawBody.length });
    return send(400);
  }
  let claimed = 0;
  try {
    for (const update of normalized.statuses)
      await dependencies.store.applyStatus(update);
    for (const { job, key } of normalized.jobs)
      if (await dependencies.queue.enqueue(job, key)) claimed += 1;
  } catch (error) {
    // Not persisted: Meta tries again, and what was claimed stays once.
    dependencies.logger.error("webhook.not_persisted", { error });
    return send(500);
  }
  dependencies.logger.info("webhook.received", {
    claimed,
    duplicates: normalized.jobs.length - claimed,
    ignored: normalized.ignored,
    statuses: normalized.statuses.length,
  });
  // A message Meta did not deliver says why, by Meta's code only: never the
  // message id, which may embed a phone number, nor whom it was for.
  for (const update of normalized.statuses)
    if (update.status === "failed")
      dependencies.logger.warn("message.failed", {
        meta_error: update.errorCode ?? null,
      });
  send(200);
}
