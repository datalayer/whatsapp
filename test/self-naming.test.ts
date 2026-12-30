import {
  quotaWords,
  renderApproval,
} from "@datalayer/agent-runtimes/lib/portable/hosts";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { asSelf, SELF, type Outgoing } from "../src/meta-port.js";
import { MemoryStore } from "../src/store.js";
import { harness, mailPresentation } from "./support/worker.js";

/**
 * Every number is one a person brought, under its own name: what the
 * service says names the number it is said by — the name Meta verified,
 * kept with the installation, which WhatsApp shows at the top of the chat —
 * and never a shared "@Datalayer" app.
 */
const ONE_AN_HOUR = {
  application: 100,
  installation: 100,
  organization: 100,
  user: 1,
};

describe("a sentence names the number it is said by", () => {
  it("says no @Datalayer in any sentence of the sources or the templates", () => {
    const said: string[] = [];
    for (const folder of ["../src/", "../src/solr/", "../templates/"]) {
      const sources = new URL(folder, import.meta.url);
      for (const name of readdirSync(sources).filter((one) =>
        /\.(ts|json)$/.test(one),
      )) {
        const code = readFileSync(new URL(name, sources), "utf8")
          // Comments say what they like.
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/^\s*\/\/.*$/gm, "");
        for (const [index, line] of code.split("\n").entries())
          if (line.includes("@Datalayer"))
            said.push(`${folder}${name}:${index + 1}`);
      }
    }
    expect(said).toEqual([]);
  });

  it("has the shared host kit name the number in its own sentences", () => {
    const quota = quotaWords(
      { limit: 60, ok: false, resetsAt: new Date(0), scope: "user" },
      "this number",
      SELF,
    );
    expect(quota).toBe(
      `${SELF} has answered 60 questions this hour for you, its limit. Ask again after 00:00 UTC.`,
    );
    const unknown = renderApproval(
      { ...mailPresentation(), tool_name: "a_tool_nobody_renders" },
      SELF,
    );
    expect(unknown.complete).toBe(false);
    expect(unknown.reasons.join(" ")).toContain(`${SELF} has no way yet`);
    expect(unknown.reasons.join(" ")).not.toContain("@Datalayer");
  });

  it("says the installation's own name in a chat, each number its own", async () => {
    for (const businessName of ["Acme SRL", 'Chez "Léa" & $1 \\ Fils']) {
      const h = harness(new MemoryStore(), { limits: ONE_AN_HOUR });
      await h.connect({ businessName });
      await h.worker.handle(h.job());
      await h.worker.handle(h.job("One more"));
      const refused = h.meta.said().at(-1);
      expect(refused).toMatch(
        /^.+ has answered 1 questions this hour for you, its limit\. Ask again after \d\d:\d\d UTC\.$/,
      );
      expect(refused?.startsWith(`${businessName} has answered`)).toBe(true);
      expect(h.meta.said().join("\n")).not.toContain(SELF);
      expect(h.meta.said().join("\n")).not.toContain("@Datalayer");
    }
  });

  it("names the number in every form of message, and refuses an installation without a name", () => {
    const forms: Outgoing[] = [
      { text: `Ask ${SELF}.`, type: "text" },
      {
        body: `Ask ${SELF}.`,
        buttons: [{ id: "a", title: "Yes" }],
        footer: `By ${SELF}`,
        type: "buttons",
      },
      {
        body: `Ask ${SELF}.`,
        label: "Open",
        type: "cta",
        url: "https://datalayer.ai",
      },
    ];
    for (const form of forms) {
      const sent = JSON.stringify(asSelf(form, "Acme SRL"));
      expect(sent).toContain("Ask Acme SRL.");
      expect(sent).not.toContain(SELF);
    }
    expect(() => asSelf({ text: `Ask ${SELF}.`, type: "text" }, "")).toThrow(
      /without a name/,
    );
  });

  it("leaves an agent's own words alone", async () => {
    const answer: Outgoing = {
      text: "Our handle is @Datalayer, and Acme SRL is not us.",
      type: "text",
    };
    expect(asSelf(answer, "Acme SRL")).toBe(answer);

    const h = harness(new MemoryStore());
    await h.connect();
    h.agent.script = [
      { kind: "text", text: "Write to @Datalayer on Slack." },
      { kind: "completion" },
    ];
    await h.worker.handle(h.job());
    expect(h.meta.said().at(-1)).toBe("Write to @Datalayer on Slack.");
  });
});
