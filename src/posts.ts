import {
  DELIVERY_HEADER,
  DELIVERY_KEY_HEADER,
  DELIVERY_ROUTE,
  deliverySignature,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  type Clock,
  type Logger,
  type SecretCipher,
} from "@datalayer/agent-runtimes/lib/portable/hosts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

import { GROUP_ID } from "./domain.js";
import {
  MetaError,
  PAIR_RETRY_MS,
  type MetaPort,
  type RecipientType,
} from "./meta-port.js";
import type { Route, Routes } from "./server.js";
import {
  installationData,
  type Installation,
  type WhatsAppStore,
} from "./store.js";
import { BodyTooLargeError, rawBodyOf, sameSecret } from "./verify.js";
import { WINDOW_MS, type WindowKeeper } from "./window.js";

/**
 * An agent posts on its own: Datalayer (ai-agents) asks, signed as its
 * deliveries are, and the number writes one free-form text, its first line
 * the agent's name — in a group of the number, or in a linked person's own
 * chat. Only inside the 24-hour customer service window of that chat, as
 * this service keeps it: outside it the post is refused in a sentence,
 * never sent as a template, never held for later. A person who wrote `stop`
 * is never written to. Answered at once with Meta's message id or the
 * refusal; the words are never logged.
 *
 * A group has a window too: Meta opens one with the whole group when anyone
 * writes in it. This service keeps a group's window from the questions the
 * number was asked there (the group's chat row), which is never later than
 * Meta's: a post in a group goes only within 24 hours of the last one.
 */

/** Where Datalayer asks for a post, and for a place's name, beside the delivery route. */
export const POST_ROUTE = `${DELIVERY_ROUTE}/post`;
export const PLACE_ROUTE = `${DELIVERY_ROUTE}/place`;

/** The largest body either route reads. */
export const POST_BODY_LIMIT = 16 * 1024;
/** How old a signed request may be, in seconds. */
export const POST_TOLERANCE_SECONDS = 300;
/** A post's words, in characters. */
export const POST_TEXT_LIMIT = 2000;
/** More distinct people mentioned than this is a mass mention. */
export const POST_MENTION_LIMIT = 5;

const POSTED_CACHE_SIZE = 1000;

export type PostRefusalCode =
  | "unknown_installation"
  | "not_verified"
  | "invalid"
  | "too_long"
  | "mass_mentions"
  | "not_in_place"
  | "window_closed"
  | "opted_out"
  | "rate_limited"
  | "provider";

const STATUS: Record<PostRefusalCode, number> = {
  invalid: 422,
  mass_mentions: 422,
  not_in_place: 409,
  not_verified: 401,
  opted_out: 409,
  provider: 502,
  rate_limited: 429,
  too_long: 422,
  unknown_installation: 404,
  window_closed: 409,
};

/** What each refusal says: one sentence, no secret, none of the post's words. */
export const POST_WORDS = {
  invalid: "The request is not one this service reads.",
  massMentions: `This text would notify many people (@everyone, @all, or more than ${POST_MENTION_LIMIT} people): it is posted only when notifying everyone was allowed.`,
  notInPlace:
    "This number is not in that group, or the group does not exist or is suspended.",
  notVerified: "The request was not signed by Datalayer for this number.",
  optedOut:
    "This person wrote stop to this number: an agent does not write to them on its own.",
  paused: "This number is paused: it says nothing until it is resumed.",
  provider: (code?: number) =>
    `WhatsApp did not take the post${code === undefined ? "" : ` (code ${code})`}: nothing was posted.`,
  rateLimited: (seconds: number) =>
    `WhatsApp is limiting messages to this chat: try again in ${seconds} seconds.`,
  tooLarge: `The request is larger than ${POST_BODY_LIMIT / 1024} KB.`,
  tooLong: `A post is at most ${POST_TEXT_LIMIT} characters.`,
  unknownInstallation: "No WhatsApp number is connected under this address.",
  windowClosedDirect:
    "This person has not written to this number in the last 24 hours: WhatsApp lets it write to them only after they do.",
  windowClosedGroup:
    "Nobody has asked this number anything in this group in the last 24 hours: WhatsApp lets it write there only after someone does.",
} as const;

/** What a route answers: the status, the JSON body, and `Retry-After` when limited. */
export type PostAnswer = Readonly<{
  body: Record<string, unknown>;
  retryAfter?: number;
  status: number;
}>;

function refusal(
  code: PostRefusalCode,
  detail: string,
  retryAfter?: number,
): PostAnswer {
  return {
    body: {
      ok: false,
      error: code,
      detail,
      ...(retryAfter === undefined ? {} : { retry_after: retryAfter }),
    },
    ...(retryAfter === undefined ? {} : { retryAfter }),
    status: STATUS[code],
  };
}

const placeSchema = z
  .object({
    kind: z.enum(["channel", "direct"]),
    id: z.string().min(1).max(255),
  })
  .strict();

const postSchema = z
  .object({
    post: z.string().min(1).max(64),
    key: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
    deployment_uid: z.string().min(1).max(128),
    agent: z.string().trim().min(1).max(80),
    place: placeSchema,
    text: z.string(),
    mass_mentions: z.boolean().optional(),
  })
  .strict();

const placeBodySchema = z.object({ place: placeSchema }).strict();

/** A person's id as the installation knows them (their BSUID): printable, no space. */
const PERSON_ID = /^[\x21-\x7e]{1,255}$/;

const BROADCAST = /(?:^|[^\p{L}\p{N}@])@(?:everyone|all)(?![\p{L}\p{N}])/iu;
/** A person mentioned as WhatsApp writes one: `@` and their number. */
const PERSON_MENTION = /@\+?(\d[\d\s-]{4,18}\d)/g;

/**
 * Whether a text would notify many: the bare words `@everyone` and `@all`,
 * or more than five distinct people mentioned by their number.
 */
export function notifiesMany(text: string): boolean {
  if (BROADCAST.test(text)) return true;
  const people = new Set<string>();
  for (const match of text.matchAll(PERSON_MENTION))
    people.add((match[1] ?? "").replace(/\D/g, ""));
  return people.size > POST_MENTION_LIMIT;
}

/** The message an agent posts: its name in bold on the first line, then its words as written. */
export function agentPost(agent: string, text: string): string {
  const name = agent.replace(/[*\s]+/g, " ").trim();
  return `*${name}*\n${text}`;
}

type Headers = (name: string) => string | undefined;

/** Where a post goes, once it may: the recipient, and what the place is called. */
type Reached = Readonly<{
  id: string;
  /** A group's subject; never a person's name. */
  name: string;
  recipientType: RecipientType;
}>;

export type ChannelPostsDependencies = Readonly<{
  store: Pick<
    WhatsAppStore,
    "chat" | "claimEvent" | "group" | "installationByHost" | "releaseEvent"
  >;
  cipher: Pick<SecretCipher, "decrypt">;
  port: Pick<MetaPort, "send">;
  /** Each message the number sends is counted as Meta's meter counts it. */
  window: Pick<WindowKeeper, "sent">;
  clock: Pick<Clock, "now">;
  logger: Logger;
}>;

export class ChannelPosts {
  /** What a key posted, kept while this process lives: answered to a duplicate. */
  readonly #posted = new Map<string, string>();

  constructor(readonly deps: ChannelPostsDependencies) {}

  /**
   * The installation, read once, when the request is Datalayer's for it: a
   * fresh timestamp, the key the registration was answered named in its
   * header, and the signature of `<timestamp>.<body>` under the
   * installation's own secret, compared in constant time.
   */
  async #verified(
    hostUid: string,
    header: Headers,
    rawBody: Buffer,
  ): Promise<{ installation: Installation } | { refused: PostAnswer }> {
    const installation = hostUid
      ? await this.deps.store.installationByHost(hostUid)
      : undefined;
    if (!installation?.deliverySecret || installation.state === "removed")
      return {
        refused: refusal(
          "unknown_installation",
          POST_WORDS.unknownInstallation,
        ),
      };
    const unverified = {
      refused: refusal("not_verified", POST_WORDS.notVerified),
    };
    const timestamp = header(TIMESTAMP_HEADER) ?? "";
    const key = header(DELIVERY_KEY_HEADER) ?? "";
    // No shared-secret window for posts: the key is required, and the kept one.
    if (!installation.deliveryKey || key !== installation.deliveryKey)
      return unverified;
    if (!/^\d{1,12}$/.test(timestamp)) return unverified;
    const stamp = Number(timestamp);
    const now = Math.floor(this.deps.clock.now() / 1000);
    if (Math.abs(now - stamp) > POST_TOLERANCE_SECONDS) return unverified;
    const secret = this.deps.cipher.decrypt(
      installation.deliverySecret,
      installationData(
        "delivery",
        installation.wabaId,
        installation.phoneNumberId,
      ),
    );
    if (
      !sameSecret(
        header(SIGNATURE_HEADER) ?? "",
        deliverySignature(secret, stamp, rawBody),
      )
    )
      return unverified;
    return { installation };
  }

  #parsed(rawBody: Buffer): unknown {
    try {
      return JSON.parse(rawBody.toString("utf8")) as unknown;
    } catch {
      return undefined;
    }
  }

  /**
   * Whether the number may write there now, on its own: a group of the
   * number, or a person's own chat, inside the 24-hour window this service
   * keeps for it; never to a person who wrote `stop`.
   */
  async #reach(
    installation: Installation,
    place: z.infer<typeof placeSchema>,
  ): Promise<Reached | PostAnswer> {
    if (installation.state === "paused")
      return refusal("not_in_place", POST_WORDS.paused);
    const { phoneNumberId } = installation;
    const open = (lastInboundAt: Date | undefined): boolean =>
      lastInboundAt !== undefined &&
      this.deps.clock.now() - lastInboundAt.getTime() < WINDOW_MS;
    if (place.kind === "channel") {
      if (!GROUP_ID.test(place.id))
        return refusal("invalid", POST_WORDS.invalid);
      // The group and its chat row are read together: two reads, no more.
      const [group, chat] = await Promise.all([
        this.deps.store.group(phoneNumberId, place.id),
        this.deps.store.chat({ phoneNumberId, userId: place.id }),
      ]);
      if (!group || group.state !== "active")
        return refusal("not_in_place", POST_WORDS.notInPlace);
      if (!open(chat?.lastInboundAt))
        return refusal("window_closed", POST_WORDS.windowClosedGroup);
      return { id: place.id, name: group.subject, recipientType: "group" };
    }
    if (!PERSON_ID.test(place.id))
      return refusal("invalid", POST_WORDS.invalid);
    const chat = await this.deps.store.chat({
      phoneNumberId,
      userId: place.id,
    });
    if (chat?.noticesStopped) return refusal("opted_out", POST_WORDS.optedOut);
    if (!open(chat?.lastInboundAt))
      return refusal("window_closed", POST_WORDS.windowClosedDirect);
    return { id: place.id, name: "", recipientType: "individual" };
  }

  #failed(error: unknown, recipientType: RecipientType): PostAnswer {
    if (error instanceof MetaError) {
      if (error.outsideWindow)
        return refusal(
          "window_closed",
          recipientType === "group"
            ? POST_WORDS.windowClosedGroup
            : POST_WORDS.windowClosedDirect,
        );
      if (error.groupGone)
        return refusal("not_in_place", POST_WORDS.notInPlace);
      if (error.pairRateLimited || error.groupRateLimited) {
        const seconds = PAIR_RETRY_MS / 1000;
        return refusal(
          "rate_limited",
          POST_WORDS.rateLimited(seconds),
          seconds,
        );
      }
      return refusal("provider", POST_WORDS.provider(error.code));
    }
    return refusal("provider", POST_WORDS.provider());
  }

  /** `POST /datalayer/deliveries/:hostUid/post`. */
  async post(
    hostUid: string,
    header: Headers,
    rawBody: Buffer,
  ): Promise<PostAnswer> {
    const verified = await this.#verified(hostUid, header, rawBody);
    if ("refused" in verified) return verified.refused;
    const { installation } = verified;
    const parsed = postSchema.safeParse(this.#parsed(rawBody));
    if (!parsed.success) return refusal("invalid", POST_WORDS.invalid);
    const body = parsed.data;
    const named = header(DELIVERY_HEADER);
    if (named !== undefined && named !== body.post)
      return refusal("invalid", POST_WORDS.invalid);
    if (body.text.trim().length === 0)
      return refusal("invalid", POST_WORDS.invalid);
    if ([...body.text].length > POST_TEXT_LIMIT)
      return refusal("too_long", POST_WORDS.tooLong);
    if (body.mass_mentions !== true && notifiesMany(body.text))
      return refusal("mass_mentions", POST_WORDS.massMentions);
    const reached = await this.#reach(installation, body.place);
    if ("status" in reached) return reached;
    if (!installation.businessToken)
      return refusal("unknown_installation", POST_WORDS.unknownInstallation);

    const claim = `post:${hostUid}:${body.key}`;
    if (!(await this.deps.store.claimEvent(claim)))
      return {
        body: {
          ok: true,
          duplicate: true,
          id: this.#posted.get(claim) ?? "",
          place: { id: reached.id, name: reached.name },
        },
        status: 200,
      };
    let id: string;
    try {
      id = await this.deps.port.send(
        this.deps.cipher.decrypt(
          installation.businessToken,
          installationData(
            "business-token",
            installation.wabaId,
            installation.phoneNumberId,
          ),
        ),
        installation.phoneNumberId,
        reached.id,
        { text: agentPost(body.agent, body.text), type: "text" },
        reached.recipientType,
        // The caller waits for the answer: a pair rate limit is said, not waited.
        0,
      );
    } catch (error) {
      // Nothing was posted: the same key may be sent again.
      await this.deps.store.releaseEvent(claim);
      const answer = this.#failed(error, reached.recipientType);
      this.deps.logger.warn("channel_post.refused", {
        code: error instanceof MetaError ? error.code : undefined,
        error: answer.body.error,
        post: body.post,
      });
      return answer;
    }
    this.#posted.set(claim, id);
    if (this.#posted.size > POSTED_CACHE_SIZE) {
      const oldest = this.#posted.keys().next().value;
      if (oldest !== undefined) this.#posted.delete(oldest);
    }
    // Counted as Meta's meter counts it, beside the answer: never the post's failure.
    void this.deps.window
      .sent(installation.phoneNumberId, "service")
      .catch((error: unknown) =>
        this.deps.logger.warn("channel_post.not_counted", { error }),
      );
    this.deps.logger.info("channel_post.posted", {
      place: reached.recipientType,
      post: body.post,
    });
    return {
      body: {
        ok: true,
        id,
        place: { id: reached.id, name: reached.name },
        duplicate: false,
      },
      status: 200,
    };
  }

  /**
   * `POST /datalayer/deliveries/:hostUid/place`: a group's subject and
   * whether the number may write there now, refused as a post would be;
   * a person's chat has no name.
   */
  async place(
    hostUid: string,
    header: Headers,
    rawBody: Buffer,
  ): Promise<PostAnswer> {
    const verified = await this.#verified(hostUid, header, rawBody);
    if ("refused" in verified) return verified.refused;
    const parsed = placeBodySchema.safeParse(this.#parsed(rawBody));
    if (!parsed.success) return refusal("invalid", POST_WORDS.invalid);
    const reached = await this.#reach(verified.installation, parsed.data.place);
    if ("status" in reached) return reached;
    return {
      body: {
        ok: true,
        place: { id: reached.id, name: reached.name },
        member: true,
      },
      status: 200,
    };
  }
}

/** One of the two routes as an HTTP handler: the body read once, bounded, the answer written. */
export function postRoute(
  handle: (
    hostUid: string,
    header: Headers,
    rawBody: Buffer,
  ) => Promise<PostAnswer>,
): Route {
  return async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const write = (answer: PostAnswer, extra: Record<string, string> = {}) => {
      response.writeHead(answer.status, {
        "content-type": "application/json",
        ...(answer.retryAfter === undefined
          ? {}
          : { "retry-after": String(answer.retryAfter) }),
        ...extra,
      });
      response.end(JSON.stringify(answer.body));
    };
    let rawBody: Buffer;
    try {
      rawBody = await rawBodyOf(request, POST_BODY_LIMIT);
    } catch (error) {
      if (!(error instanceof BodyTooLargeError)) throw error;
      // Kept no further: the rest drains, and the connection closes after the answer.
      write(refusal("invalid", POST_WORDS.tooLarge), { connection: "close" });
      request.resume();
      return;
    }
    const hostUid =
      (request as IncomingMessage & { params?: Record<string, string> }).params
        ?.hostUid ?? "";
    const header: Headers = (name) => {
      const value = request.headers[name.toLowerCase()];
      return Array.isArray(value) ? value[0] : value;
    };
    let answer: PostAnswer;
    try {
      answer = await handle(hostUid, header, rawBody);
    } catch {
      // Nothing is known to be posted: said as a provider failure, no detail of the error.
      answer = refusal("provider", POST_WORDS.provider());
    }
    write(answer);
  };
}

/** The two routes, served beside the delivery route. */
export function postRoutes(dependencies: ChannelPostsDependencies): Routes {
  const posts = new ChannelPosts(dependencies);
  return {
    [`POST ${POST_ROUTE}`]: postRoute((...input) => posts.post(...input)),
    [`POST ${PLACE_ROUTE}`]: postRoute((...input) => posts.place(...input)),
  };
}
