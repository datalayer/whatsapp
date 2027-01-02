import type { HostDelivery } from "@datalayer/agent-runtimes/lib/portable/hosts";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DeliveryQueueJob } from "../../src/deliveries.js";
import { placementOf } from "../../src/placement.js";
import { approvalPressId, STOP_ID } from "../../src/render.js";
import { SolrWorkQueue } from "../../src/solr/queue.js";
import { SolrRecords } from "../../src/solr/records.js";
import { MemoryStore } from "../../src/store.js";
import type { WhatsAppJob } from "../../src/webhook.js";
import { TURN_RENEW_MS } from "../../src/worker.js";
import { MemorySolr } from "../support/memory-solr.js";
import { ALICE, PHONE_NUMBER_ID, WABA } from "../support/meta.js";
import { harness, mailPresentation } from "../support/worker.js";

/**
 * The worker as the service runs it: its queue, its turns and its deliveries
 * together. An approval is shown, and can be decided, while the turn that
 * waits for it runs.
 */

describe("an approval asked while its turn runs", () => {
  let stop: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await stop?.();
    stop = undefined;
  });

  /** The first turn's stream is silent, its call held, until `decide`. */
  async function working() {
    const h = harness(new MemoryStore());
    await h.connect();
    await h.store.recordInbound(
      { phoneNumberId: PHONE_NUMBER_ID, userId: ALICE, wabaId: WABA },
      new Date(h.clock.now()),
    );
    h.asPerson.approvals.set("ap-1", {
      owner: ALICE,
      presentation: mailPresentation(),
    });
    let decide!: () => void;
    const decided = new Promise<void>((resolve) => (decide = resolve));
    h.agent.onStream = async () => decided;
    const queue = new SolrWorkQueue<WhatsAppJob | DeliveryQueueJob>(
      new SolrRecords(new MemorySolr()),
      { placementOf, pollMs: 10, stopMs: 50 },
    );
    queue.start((job) => h.worker.handle(job));
    stop = async () => {
      decide();
      await queue.stop();
    };
    return { decide, h, queue };
  }

  const asked = (): DeliveryQueueJob => ({
    delivery: {
      delivery: "dl-1",
      event: "approval.requested",
      payload: {
        approval_id: "ap-1",
        deployment_uid: "dep-desk",
        presentation: "v1",
        session_uid: "whatsapp-s",
        target: { phoneNumberId: PHONE_NUMBER_ID, userId: ALICE },
        tool_name: "send_email",
      },
    } satisfies HostDelivery,
    hostUid: `host-${PHONE_NUMBER_ID}`,
    kind: "delivery",
  });

  it("is shown in the chat and decided there, then the turn answers", async () => {
    const { decide, h, queue } = await working();
    await queue.enqueue(h.job("Send the decision."));
    await expect.poll(() => h.agent.started).toHaveLength(1);
    await queue.enqueue(asked());
    await expect
      .poll(() => JSON.stringify(h.meta.sent()))
      .toContain(approvalPressId("approve", "ap-1"));
    for (const choice of ["approve", "yes-approve"] as const) {
      const before = h.meta.sent().length;
      await queue.enqueue(
        h.job(undefined, {
          reply: { id: approvalPressId(choice, "ap-1"), title: choice },
          text: undefined,
          type: "interactive",
        }),
      );
      await expect.poll(() => h.meta.sent().length).toBeGreaterThan(before);
    }
    expect(h.asPerson.decisions).toHaveLength(1);
    expect(h.meta.said()).not.toContain("Hello.");
    decide();
    await expect.poll(() => h.meta.said().join("\n")).toContain("Hello.");
  });

  it("keeps a chat's next question for after it, then answers it", async () => {
    const { decide, h, queue } = await working();
    await queue.enqueue(h.job("One?"));
    await queue.enqueue(h.job("Two?"));
    await expect.poll(() => h.agent.started).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.agent.started).toHaveLength(1);
    decide();
    await expect.poll(() => h.agent.started).toHaveLength(2);
  });
});

describe("a turn whose stream says nothing", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps its chat past the five minutes of its claim, and lets go at its end", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = harness(new MemoryStore());
    await h.connect();
    let decide!: () => void;
    const decided = new Promise<void>((resolve) => (decide = resolve));
    h.agent.onStream = async () => decided;
    const renewed = vi.spyOn(h.store, "renewTurn");
    const turn = h.worker.handle(h.job("One?"));
    await expect.poll(() => h.agent.started).toHaveLength(1);
    vi.advanceTimersByTime(7 * TURN_RENEW_MS);
    expect(renewed).toHaveBeenCalledTimes(7);
    decide();
    await turn;
    vi.advanceTimersByTime(3 * TURN_RENEW_MS);
    expect(renewed).toHaveBeenCalledTimes(7);
  });
});

describe("where the worker works each job", () => {
  const h = harness(new MemoryStore());

  it("keeps a chat's questions in order, apart from a group's", () => {
    const question = placementOf(h.job("What changed?"));
    expect(question.lane).toBe("turn");
    expect(placementOf(h.job("And since?"))).toEqual(question);
    const group = placementOf(h.job("What changed?", { groupId: "g1" }));
    expect(group.lane).toBe("turn");
    expect(group.order).not.toBe(question.order);
  });

  it("works words, buttons and decisions beside the turns", () => {
    const press = (reply: string) =>
      h.job(undefined, {
        reply: { id: reply, title: "-" },
        text: undefined,
        type: "interactive",
      });
    for (const job of [
      h.job("stop"),
      press(STOP_ID),
      press(approvalPressId("approve", "ap-1")),
      h.job(undefined, { text: undefined, type: "reaction" }),
    ])
      expect(placementOf(job).lane).toBe("short");
  });
});
