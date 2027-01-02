import {
  scopeOf,
  type AllowanceView,
  type HostSelf,
} from "@datalayer/agent-runtimes/lib/portable/hosts";

/**
 * The applications a number allows, read from Datalayer's installation
 * (`GET /agents/hosts/self`, read before each message). Where each answers
 * is said, never what authorizes: in any group of the number (the
 * any-channel application), in the groups bound to it, or in 1:1 chats only.
 * A group is WhatsApp's channel; a 1:1 chat with the number is direct.
 */
export type Allowance = AllowanceView &
  Readonly<{ scope: "anywhere" | "channels" | "direct" }>;

/** An application answers a host only while always on (a paused number is said apart). */
export function allowancesOf(self: HostSelf): Allowance[] {
  return self.deployments.map((one) => ({
    applicationId: one.uid,
    enabled: one.alwaysOn,
    name: one.agentspecName || one.uid,
    scope: scopeOf(self, one.uid),
  }));
}

/** A deployment's application name, as the installation allows it. */
export function applicationName(
  self: HostSelf,
  uid: string | undefined,
): string {
  return (
    (uid && self.deployments.find((one) => one.uid === uid)?.agentspecName) ||
    "The application"
  );
}
