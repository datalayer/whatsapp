import { describe, expect, it } from "vitest";

import { readConfig, SETTINGS } from "../src/config.js";
import { ENVIRONMENT } from "./support/environment.js";

describe("the settings", () => {
  it("reads a complete development environment", () => {
    const config = readConfig(ENVIRONMENT);
    expect(config.DATALAYER_WHATSAPP_ROLE).toBe("all");
    expect(config.PORT).toBe(3000);
    // Datalayer has no Meta app, number or token: every app is brought for
    // an agent, and no setting names one, nor anything a verify token is
    // derived from.
    expect(
      SETTINGS.filter((name) =>
        /_APP_ID|_APP_SECRET|VERIFY|TOKEN|PHONE|NUMBER/.test(name),
      ),
    ).toEqual([]);
    expect(
      SETTINGS.filter((name) => name.startsWith("DATALAYER_WHATSAPP_")).sort(),
    ).toEqual([
      "DATALAYER_WHATSAPP_APP_URL",
      "DATALAYER_WHATSAPP_GRAPH_URL",
      "DATALAYER_WHATSAPP_ROLE",
      "DATALAYER_WHATSAPP_SECRET_KEY",
      "DATALAYER_WHATSAPP_SECRET_KEY_VERSION",
      "DATALAYER_WHATSAPP_SOLR_COLLECTION",
      "DATALAYER_WHATSAPP_WORKER_TURNS",
    ]);
  });

  it("refuses by name a missing secret", () => {
    const missing: Record<string, string | undefined> = { ...ENVIRONMENT };
    delete missing.DATALAYER_WHATSAPP_SECRET_KEY;
    expect(() => readConfig(missing)).toThrow(
      /DATALAYER_WHATSAPP_SECRET_KEY: missing/,
    );
  });

  it("keeps production, and every role apart, on Solr", () => {
    expect(() =>
      readConfig({ ...ENVIRONMENT, NODE_ENV: "production" }),
    ).toThrow(/DATALAYER_SOLR_URL: production keeps its work in Solr/);
    expect(() =>
      readConfig({ ...ENVIRONMENT, DATALAYER_WHATSAPP_ROLE: "ingress" }),
    ).toThrow(/the ingress role shares its durable queue in Solr/);
    expect(() =>
      readConfig({ ...ENVIRONMENT, DATALAYER_WHATSAPP_ROLE: "gateway" }),
    ).toThrow(/DATALAYER_WHATSAPP_ROLE/);
    expect(() =>
      readConfig({
        ...ENVIRONMENT,
        DATALAYER_SOLR_URL: "http://solr.example.test:8983/solr",
      }),
    ).toThrow(/DATALAYER_SOLR_PASSWORD: Solr is reached with its URL/);
    expect(() =>
      readConfig({
        ...ENVIRONMENT,
        DATALAYER_SOLR_PASSWORD: "test-only",
        DATALAYER_SOLR_URL: "http://solr.example.test:8983/",
        DATALAYER_SOLR_USERNAME: "solr",
      }),
    ).toThrow(/ending in \/solr/);
    const config = readConfig({
      ...ENVIRONMENT,
      DATALAYER_SOLR_PASSWORD: "test-only",
      DATALAYER_SOLR_URL: "http://solr.example.test:8983/solr",
      DATALAYER_SOLR_USERNAME: "solr",
      DATALAYER_WHATSAPP_ROLE: "worker",
      NODE_ENV: "production",
    });
    expect(config.DATALAYER_WHATSAPP_SOLR_COLLECTION).toBe("whatsapp");
    // PostgreSQL is gone: no setting names it.
    expect(SETTINGS).not.toContain("DATABASE_URL");
  });
});
