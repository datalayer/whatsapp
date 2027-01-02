import { choiceOf, wordOf } from "./commands.js";
import type { DeliveryQueueJob } from "./deliveries.js";
import { approvalPressOf, STOP_ID } from "./render.js";
import { deliveryPlacement, type Placement } from "./solr/queue.js";
import type { MessageJob, WhatsAppJob } from "./webhook.js";

/**
 * Where the queue works a job (`solr/queue.ts`). Among the turns, one at a
 * time per chat or group and as they were written: what may be a question.
 * Beside them, never waiting for a turn: a delivery, a word (`stop`), an
 * approval's buttons, a chosen agent, and Meta's account and group events.
 */
export function placementOf(job: WhatsAppJob | DeliveryQueueJob): Placement {
  switch (job.kind) {
    case "delivery":
      return deliveryPlacement(job);
    case "account":
      return { lane: "short", order: `account:${job.wabaId}` };
    case "group":
      return { lane: "short", order: `groups:${job.phoneNumberId}` };
    case "message":
      return asks(job)
        ? {
            lane: "turn",
            order: `chat:${job.phoneNumberId}:${job.groupId ?? job.userId}`,
          }
        : { lane: "short" };
  }
}

/** Whether a message may be a question: the worker reads the same signs, in `#message`. */
function asks(job: MessageJob): boolean {
  if (job.system || job.reaction || job.type === "reaction") return false;
  // In a group the 1:1 words and buttons are not read.
  if (job.groupId !== undefined) return true;
  return !(
    job.type === "button" ||
    job.reply?.id === STOP_ID ||
    wordOf(job.text) ||
    approvalPressOf(job.reply?.id) ||
    choiceOf(job.reply?.id)
  );
}
