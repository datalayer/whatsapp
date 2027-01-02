[![Datalayer](https://images.datalayer.io/legacy/datalayer-25.svg)](https://datalayer.ai)

[![Become a Sponsor](https://img.shields.io/static/v1?label=Become%20a%20Sponsor&message=%E2%9D%A4&logo=GitHub&style=flat&color=1ABC9C)](https://github.com/sponsors/datalayer)

# ☰ 💬 Datalayer for WhatsApp

A person brings **their own Meta app and WhatsApp number** for an agent they run on Datalayer, and the agent answers on that number: the same session, rules, tools, connections, approvals and record as on datalayer.ai. WhatsApp is a host of Datalayer's existing session and approval contracts (the shared host kit in agent-runtimes' `src/portable/hosts`, `kind: "whatsapp"`); it is not a separate agent runtime. The service speaks Meta's WhatsApp Business Platform (Cloud API) directly.

**Datalayer has no Meta app, no number and no token of its own, and the service's environment holds none.** Every app is one a person brings for an agent, registered through the install route and kept encrypted with its installation; a webhook for an app nobody brought is refused before anything is read.

**State:** groups (`src/groups.ts`) and their management from the Ship card with the Official Business Account (`src/manage.ts`), the webhook ingress (`src/webhook.ts`), the install of a brought Meta app (`src/install.ts`) and removal (`src/removal.ts`), the worker's 1:1 turn (`src/worker.ts`, Meta behind `src/meta-port.ts`, WhatsApp's forms in `src/render.ts`), Datalayer's deliveries (`src/deliveries.ts`) and approvals (`src/approvals.ts`), an agent's own posts (`src/posts.ts`), the words a person writes (`src/commands.ts`) and the 24-hour window keeper (`src/window.ts`, the notice templates in `templates/`).

## What it does today

- `GET /whatsapp/apps/<app id>/events` answers Meta's endpoint verification (`hub.challenge`) when `hub.verify_token` is the verify token the person brought with that app (kept encrypted with its installation); 404 for an app no kept installation has, 403 for another token. Each brought app has its own address: there is no shared one.
- `POST /whatsapp/apps/<app id>/events` answers 404 for an app no kept installation has, before the body is read; then reads the raw body up to 3 MB (413 past it), checks `X-Hub-Signature-256` (the HMAC-SHA256 of the raw body with that app's own secret; 401 for any other), reads only the entries of the business accounts that app's installations hold, claims each message once by its `wamid` and enqueues it with its claim in one transaction, keeps each sent message's furthest status (`sent`, `delivered`, `read`, `played`, `failed`), hands account events to the worker with the app they came through, and answers 200 at once: the worker does the rest, the ingress never calls Meta or Datalayer. A duplicate claims nothing and is answered 200; anything not persisted is answered 500, so that Meta tries again. A webhook costs one lookup of the app's installations by its id (one Solr query, not cached, so a removal is seen at once by every ingress replica), then one write per status and per message.
- Every phone number Meta sends is dropped at the ingress: a person is their business-scoped user id (BSUID), never their number.
- `/healthz` and `/readyz` on every role.

## Connect a number

Datalayer has no Meta app for WhatsApp and is not a Meta Tech Provider. **The number answers through a Meta app the person brings**, created under their own business portfolio: the number, its webhook, its quality rating and its billing stay their own. It is connected for one agent, from a terminal (`agent channels whatsapp install`, its options in `--help`) or from the agent's **Ship → WhatsApp** card in Datalayer; either makes the pending installation at Datalayer (a one-use bind code, good for ten minutes) and posts what the person brought to this service (from a browser, Datalayer's web origin only: CORS).

### What the service needs, and where it is in Meta's console

Create a Meta app of type Business with the WhatsApp product at [developers.facebook.com](https://developers.facebook.com/apps), and add the number to it. Then:

| Value                     | Sent as           | Where a person finds it                                                                                                                                                                                                                                                                                             |
| ------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The app's id              | `app_id`          | The app's dashboard → **App settings → Basic** → _App ID_.                                                                                                                                                                                                                                                          |
| The app's secret          | `app_secret`      | Same page → _App secret_ → **Show**.                                                                                                                                                                                                                                                                                |
| The phone number's id     | `phone_number_id` | The app's dashboard → **WhatsApp → API Setup** → _Phone number ID_ under the sending number (also WhatsApp Manager → **Account tools → Phone numbers**). Needed only when the token reaches several numbers.                                                                                                        |
| An access token           | `token`           | [Business settings](https://business.facebook.com/settings) → **Users → System users**: add a system user, assign it the app and the WhatsApp account, then **Generate token** for that app with `whatsapp_business_messaging` and `whatsapp_business_management`. Not the temporary token of API Setup (24 hours). |
| A webhook verify token    | `verify_token`    | Nowhere: the person chooses it (8 to 256 printable characters, no space; `openssl rand -hex 24` makes one), sends it here, and types the same one in the app's webhook settings after the install.                                                                                                                  |
| The business account's id | `waba_id`         | **WhatsApp → API Setup** → _WhatsApp Business Account ID_. Needed only when the token's grant names no account.                                                                                                                                                                                                     |
| The number's PIN          | `pin`             | The six digits of the number's two-step verification (WhatsApp Manager → the number → **Two-step verification**). Needed only when the number has one already.                                                                                                                                                      |

With these go the bind code, the business's support contact (said in every chat) and its https privacy page, both kept with the installation.

### The install

`POST /whatsapp/install` takes `{bind_code, app_id, app_secret, token, verify_token, phone_number_id?, waba_id?, pin?, support, privacy}` and nothing else. The service reads the token with Meta's `debug_token`, asked with the app's own token (`<app_id>|<app_secret>` as a bearer, never in an address): it must be that app's, valid, and have both permissions. The business account and the number are found from the token's `whatsapp_business_management` targets: the number named, else the only one the token reaches.

The service then subscribes the app to the account's webhooks, registers the number for the Cloud API unless it is registered there already (`platform_type` `CLOUD_API`: registering again would need its PIN), with the PIN given or one the service makes, creates the three notice templates, binds the installation at Datalayer as `<waba_id>:<phone_number_id>`, registers where Datalayer pushes its deliveries, and keeps the host key, the business token, the PIN, the delivery secret, the app's secret and the verify token encrypted (AES-256-GCM under `DATALAYER_WHATSAPP_SECRET_KEY`, each bound to its installation as `<what>:<waba_id>:<phone_number_id>`). A spent or expired bind code, or any refusal by Meta, keeps nothing, and a refused step is logged as `install.meta_refused` with the step and Meta's codes; connecting the same number again replaces its installation.

It answers `{connected: true, name, callback_url, fields}`: the app's webhook address, `<DATALAYER_WHATSAPP_APP_URL>/whatsapp/apps/<app id>/events`, and the ten fields this service reads (`messages`, the five account fields and the Groups API's four).

### The webhook, after the install

In the app's dashboard → **WhatsApp → Configuration → Webhook → Edit**, the person pastes the callback URL the install answered and the verify token they chose, and saves: Meta calls the address at once, and the service answers its challenge because the token is the one kept for that app. Then they subscribe the fields the install named under **Webhook fields**. The app is registered first and its address saved after: before the install the address answers 404.

An installation is kept under its number, `<waba_id>:<phone_number_id>`, and found for a webhook by its app's id: one app may hold several numbers, all at the app's one address, each keeping its own copy of the app's secret and verify token.

Several agents may share a business account, each with its own app: Meta sends each subscribed app the account's webhooks, a message is claimed once whichever address it came to, and an account event ends the access of the app it came through only.

## Groups

Meta's Groups API lets a number with **Official Business Account** status create groups: invite-only (people join with the group's invite link), at most 8 participants, at most 10,000 groups a number, one Cloud API business a group; text, media and templates, **no interactive message** (no buttons, lists or links as buttons). Each application's groups are created by its own number, through its own app. A WhatsApp _Channel_ (one-way broadcast) is a different product, in which an application cannot answer.

The application's **Ship → WhatsApp** card manages them on a connected number, from Datalayer's web origin only (CORS), each call naming the installation by its uid at Datalayer (`host_uid`) and carrying the signed-in person's Datalayer token as a bearer: the service asks ai-agents (`GET /api/ai-agents/v1/agents/hosts/<host_uid>` with that token, which answers only the installation's owner) and neither keeps nor logs it.

| `POST`                              | Body                                                                       | Answer                                                                                           |
| ----------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `/whatsapp/manage/official`         | `{host_uid}`                                                               | `{status, status_message?, conditions, may_request, groups_allowed, manager_url}`                |
| `/whatsapp/manage/official/request` | `{host_uid, website, country, language?, links?}` (`links`: 5 to 10 pages) | the same, once Meta took the request (`409` while one runs)                                      |
| `/whatsapp/manage/groups`           | `{host_uid}`                                                               | `{groups: [{ref, group_id?, subject, state, created_at}], most_people: 8}`                       |
| `/whatsapp/manage/groups/create`    | `{host_uid, subject}` (≤ 128 characters)                                   | the groups                                                                                       |
| `/whatsapp/manage/groups/link`      | `{host_uid, group_id, reset?}`                                             | `{group_id, invite_link}`, read from Meta each time (a reset kills every older link); never kept |
| `/whatsapp/manage/groups/delete`    | `{host_uid, ref}`                                                          | the groups (deleted at Meta too: everyone is removed from it)                                    |

The status is Meta's `oba_status` (`NOT_STARTED`, `PENDING`, `UNDER_REVIEW`, `APPROVED`, `REJECTED`, `EXPIRED`, `CANCELLED`). The conditions are Meta's five, each `met`, `not_met` or `unknown`: the Business Messaging Policy (the business's own word), 30 days on the platform (counted here from the number's connection, a lower bound: Meta counts from its registration), the business portfolio's verification (`business_verification_status`), two-step verification (met when the service registered the number with its PIN, or the business gave it), the display name approved (`name_status`, in beta at Meta). A request goes to Meta's `POST /<phone_number_id>/official_business_account`; the same can be done in WhatsApp Manager (the number → Profile → Official business account → Submit Request). Meta's refusals are said in one sentence (`131215`: not eligible yet).

A group is created by its subject; Meta answers its id at once or in the `group_lifecycle_update` webhook, matched by its request (or its subject, against Meta's list of the number's groups, when the webhook did not come). The service keeps a group's id, subject and state (`creating`, `active`, `suspended`, `failed`), never a participant nor an invite link.

**In a group**, the application answers only when it is addressed: its name or the business's written in the message, the number @-mentioned, or a reply to one of the number's messages. **A group is the number's channel** (its rule at ai-agents is a channel rule named by the group id); a 1:1 chat is direct. As for Slack and Discord, with agent-runtimes' shared `resolveApplication` over the installation read before each message: in a group the agent bound to it answers, else the number's any-channel agent (`anywhere`; a number connected from an agent's card starts with that agent there); in a 1:1 chat the chat's choice (`app`), else the default. It says nothing while the number is paused; a group turned off (the channel rule `deny`, the card's _Turn off_), one no agent was shipped to, or one whose agent is not always on is told why in the group once a day — the second naming the group's id, so its owner can ship an agent there — and nothing runs. ai-agents checks the same rule at every exchange (`place_allows`). The agent CLI drives it from a terminal: `agent channels whatsapp ls|install|group|pause|resume|uninstall|post` (agent-runtimes). The person asking must have linked their Datalayer account (told once a day in the group otherwise; visitors are not answered). One session per group (the runtime mints its uid, a ULID, kept on the group's chat until `start over` or a switch), each turn run as the person who asked and charged to their quota, one turn at a time; a turn's place is `{kind: "channel", id: <group_id>}`. The answer's words and documents are written in the group; what only a 1:1 chat takes — buttons, lists, _Open in Datalayer_ (a one-use link for one person), an approval's card — goes to the person's own chat while its window is open, with a short pointer in the group; a question's buttons too, and a press there answers in the group. An @-mention's phone number is replaced by `@someone` before the question reaches Datalayer. The 1:1 words (`help`, `link`, `stop`…) are not read in a group. Meta's group events (created, deleted, suspended, cleared) update the group; participant events are counted, their people dropped.

The app's webhook needs the four group fields besides the six of a 1:1 number: `group_lifecycle_update`, `group_participants_update`, `group_settings_update`, `group_status_update` (the card lists all ten).

## Disconnect

A number stops being answered when its owner disconnects it in Datalayer (its key is then refused: found on use, and by a daily reconciliation), when the business ends the app's access to its account at Meta (`account_update`, for that app's numbers only), or when Meta refuses the business token (190). It is then removed once: the business token, the PIN, the app's secret and its verify token destroyed at once (the app's address answers 404 once none of its numbers is kept), the installation ended at Datalayer, the app taken off the business account's webhooks when no other number of the account is kept through it; late messages, deliveries and presses do nothing, and every row of the number is purged 24 hours later. The number stays the business's.

## A question in a chat

A linked person writes to the number; the worker:

- reopens the 24-hour window and says first what it held for them;
- checks their standing at Datalayer (their link), the application (the one they chose with `app`, else the number's default, allowed by the installation) and the quotas per person, number, organization and application, taken once per message (a spent one is said under the number's own name — the display name Meta verified, kept with the installation at connection; a number without one is not connected);
- says the disclosure line once per chat;
- marks the message read with the typing indicator, in one call; past the indicator's 25 seconds, ⏳ on the message; past 30 seconds, one _Still working on it_ with **Stop**, then at most one a minute;
- runs the turn as the person (the chat's session for its generation, idempotent on the message, named by its id's hash: Meta's message ids may embed a phone number);
- writes the answer whole, since WhatsApp has no edit: WhatsApp's own marks for bold, italic, strike, monospace and lists, tables of four columns or fewer in monospace, links as a numbered footer, up to 4,096 characters a message split at paragraphs into at most four messages 10 seconds apart; a longer answer, or a wider table, also comes whole as a Markdown document, with **Open in Datalayer** (a one-use link for the person);
- asks the question a turn ends on as reply buttons (three short options), a list (ten) or words.

An answer holding anything shaped like a credential is never written in the chat (a message rests at Meta for 30 days): the person gets **Open in Datalayer** only. A turn that outlives the window ends with a notice, and the answer comes with the person's reply. A person without a link is told once a day how to link; a paused number says so once a day.

## Deliveries and approvals

Datalayer pushes what happens after a turn to `POST /datalayer/deliveries/{host}`, signed with the installation's delivery secret (the hosts kit's route: five minutes at most, each delivery queued once by its id); the worker also reads every number's outbox, for what a push missed. A delivery reaches the person's chat through the window keeper: inside the 24-hour window at once, outside it held by reference with one notice, and shown when the person replies. A removed number's deliveries are left unacknowledged and unshown.

The delivery secret is kept with the key Datalayer derived it under (`ai-agents-host-deliveries-v<N>`) and the registration's version, and a push must name that key (`X-Datalayer-Delivery-Key`); a secret kept without one was derived from the platform's shared secret and is accepted until 31 December 2026, 00:00 UTC only. At start and every hour the worker asks Datalayer whether each number's webhook must be registered again (`GET /agents/hosts/self` answers `delivery.renew`), registers it again at the same address and keeps the new secret, key and version where the old ones were (the kit's `DeliveryRenewal`; `delivery.not_renewed` logged on failure, the outbox carrying the deliveries meanwhile).

An approval that waits on a linked person is one card in their chat, at most 1,024 characters: the application, the action, every material value whole, its age; **Approve**, **Reject**, **Show more**. A press answers a second message naming the action again, **Yes** or **No**; **Yes** decides at Datalayer as the person, on exactly what the card showed, once. A request that changed since its card answers _This changed — see the new request_ and the new card; a decided, expired or someone else's request is said so; there is no edit, so each outcome is a new message. Anything a host may not decide (today everything but mail), or that does not fit, is **Review in Datalayer** only, a one-use link for the person. A personal agent's operation at a company (PAP) shows its exact revision.

A personal agent's sign-in at a company is rendered as a button to the company's page through Datalayer (or the code and the page to enter it): never a token.

## The words

A person writes one of these alone in a message, in any case: `help` (what answers here, how to reach a person at the business, and these words), `status`, `app` (a list to choose the application, for a linked Datalayer account), `start over`, `stop`, `link` (a one-use button to confirm on datalayer.ai), `unlink`, `forget` (unlinked, and every row naming the person deleted at once). Inside a sentence, a word is part of the question.

## The 24-hour window

WhatsApp lets a business say anything for 24 hours after the person's last message; after that, only an approved template. The window keeper holds what comes later (an answer, an approval) by reference, sends at most one notice per person per 24 hours (`templates/`: three utility templates naming the application only, created in the business's account at install), and gives back what was held when the person replies. `stop`, with no answer running, ends notices to that person; a template Meta rejects or recategorizes pauses every notice of the account. The messages sent per number and month are counted against Meta's free tier of service messages.

## An agent posts on its own

An agent can write in a group, or to a linked person, without having been asked there. The agent's tool asks Datalayer; ai-agents decides (the agent's rules, its owner's approval, its own rate limits, and that a direct recipient is a linked person who may open the agent), then asks this service, which holds the number's business token: no Meta secret reaches the agent. Two routes sit beside the delivery route, on the ingress, signed as a delivery is (`src/posts.ts`): `POST /datalayer/deliveries/{host}/post` posts once (the post's id, its idempotency key, the agent's name, the place and the words: 2,000 characters at most, 16 KB in all), and `POST /datalayer/deliveries/{host}/place` answers a group's subject and whether the number may write there now, refused as a post would be, for the approval's preview (a person's chat has no name). Both are verified first: `X-Datalayer-Timestamp` within five minutes, `X-Datalayer-Delivery-Key` required and equal to the key kept with the installation's secret (a secret kept without a key is refused: no shared-secret window here), `X-Datalayer-Signature` compared in constant time. The request is answered at once with Meta's message id or the refusal; nothing is queued.

The post is one free-form text, its first line the agent's name in bold (`*Desk*`), then the agent's words as it wrote them. A place is a group of the number (`channel`, the group's id) or a person's own chat (`direct`, their BSUID). **Only inside the 24-hour window**, as this service keeps it: a person's chat within 24 hours of their last message; a group within 24 hours of the last question the number was asked there. Meta opens a window with the whole group when anyone writes in it; this service keeps a group's from the questions it was asked (the group's chat row), which is never later than Meta's, so a post it lets through is one Meta takes. Outside the window the post is refused in a sentence: never sent as a template, never held for later, no notice. A person who wrote `stop` is never written to by an agent on its own, inside their window or not. A key posts once: its claim is taken before the call to Meta (kept 8 days, as every claim), a second request with the same key is answered `duplicate` and sends nothing, and a failure at Meta releases the claim so the same key can be sent again. The message is counted against the number's free tier as any service message. The words are never logged.

| Refusal                | Status | When                                                                                                                          |
| ---------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `unknown_installation` | 404    | No connected number is bound under that address, or it was removed.                                                           |
| `not_verified`         | 401    | A bad signature, an old timestamp, a missing or another key.                                                                  |
| `invalid`              | 422    | A body this service does not read: an unknown field, a bad key, no words, an id of another shape, a body over 16 KB.          |
| `too_long`             | 422    | More than 2,000 characters.                                                                                                   |
| `mass_mentions`        | 422    | The bare words `@everyone` or `@all`, or more than five people mentioned by their number, unless allowed.                     |
| `not_in_place`         | 409    | The group is not one of the number's, is suspended or was deleted (Meta's 131041, 131207); also said for a paused number.     |
| `window_closed`        | 409    | Nobody wrote within 24 hours (the person; in a group, a question to the number), or Meta says so (131047).                    |
| `opted_out`            | 409    | The person wrote `stop`.                                                                                                      |
| `rate_limited`         | 429    | Meta's pair rate limit or group limit (131056, 131208): said with `Retry-After`, six seconds, never waited under the request. |
| `provider`             | 502    | Meta failed otherwise, with its code. Nothing was posted.                                                                     |

The number's own post never starts a turn: Meta reports a message the number sent as statuses, which the ingress keeps as each message's furthest status and never queues; an echo field is one this service does not subscribe to; and a message whose sender is the number's own display number is set aside (`own_message`) before anything is queued (`test/integration/posts.test.ts`). A reply to the post in a group addresses the number, as a reply to any of its messages does.

## Retention

Every hour the worker deletes chats and what they hold 30 days after the person's last message, message statuses after 30 days, claims after 8 days (Meta retries a webhook for 7), dead jobs after 14 days and quota counts after a day. Message ids are kept only as their SHA-256 (they may embed a phone number). `forget` deletes every record naming the person at once.

## Logs and dead letters

Logs are JSON lines through the hosts kit's logger (credentials and words redacted by field and shape), and WhatsApp's own scrub on top: a phone number in any writing becomes `[phone]`, a BSUID its pseudonym (salted with `DATALAYER_WHATSAPP_LOG_SALT`), wherever it appears. Spans name a number and a person by pseudonym only; counters (`turns`, `messages` by category, `notices`, `holds`, `pair_rate_limited`, `window` inside or outside) are `metric` lines.

A job that fails five times is dead, kept 14 days. `node dist/dead-letters.js list | replay <id> | payload <id> <reason…>` (in development `node --import tsx src/dead-letters-cli.ts …`) against the Solr collection (`DATALAYER_SOLR_URL`, `DATALAYER_SOLR_USERNAME`, `DATALAYER_SOLR_PASSWORD`, `DATALAYER_WHATSAPP_SOLR_COLLECTION`), with `DATALAYER_OPERATOR` naming who acts; a job is named by its uid (a ULID). There is no database role of its own any more: the bin reads and writes the collection with the service's Solr credentials, and `DATALAYER_OPERATOR` is what names who acted: `list` shows metadata and hashes only, `payload` one dead job's for a stated reason, `replay` puts it back to work; every read and replay is kept with the operator's name.

## Security and privacy

`docs/threat-model.md` (what Meta sees, what this service keeps and for how long, each threat with its control and test) and the decisions in `docs/adr/`: Meta's Cloud API directly (0001), the business-scoped user id as the identity with no phone number kept (0002), the 24-hour window and templates without content (0003). Drafts until signed off: no business token is stored before.

## Settings

| Setting                                 | What it is                                                                              |
| --------------------------------------- | --------------------------------------------------------------------------------------- |
| `NODE_ENV`                              | `development`, `test` or `production`                                                   |
| `PORT`                                  | The HTTP port (3000)                                                                    |
| `DATALAYER_WHATSAPP_ROLE`               | `ingress`, `worker`, or `all` (one process, development only)                           |
| `DATALAYER_SOLR_URL`                    | Solr's base URL, ending in `/solr`; required in production and for every role but `all` |
| `DATALAYER_SOLR_USERNAME`               | Solr's user, required with the URL                                                      |
| `DATALAYER_SOLR_PASSWORD`               | Solr's password, required with the URL                                                  |
| `DATALAYER_WHATSAPP_SOLR_COLLECTION`    | The service's collection (`whatsapp`)                                                   |
| `DATALAYER_WHATSAPP_LOG_SALT`           | What log pseudonyms are salted with (optional; `datalayer-whatsapp` otherwise)          |
| `DATALAYER_WHATSAPP_GRAPH_URL`          | The Graph API and its version (`https://graph.facebook.com/v23.0`)                      |
| `DATALAYER_WHATSAPP_SECRET_KEY`         | 32 bytes, base64: encrypts every secret at rest (host keys, brought apps' secrets)      |
| `DATALAYER_WHATSAPP_SECRET_KEY_VERSION` | The key's version (1)                                                                   |
| `DATALAYER_WHATSAPP_APP_URL`            | The service's public address (each app's webhook address, Datalayer's deliveries)       |
| `DATALAYER_API_URL`                     | Datalayer's API (ai-agents, the session API)                                            |
| `DATALAYER_WEB_URL`                     | Datalayer's web origin (links, _Open in Datalayer_, the Ship card)                      |
| `DATALAYER_DELIVERY_POLL_SECONDS`       | How often the outbox is read (30; 0 never)                                              |
| `DATALAYER_WHATSAPP_WORKER_TURNS`       | Turns one worker answers at once (16; 1 to 64); short jobs have places of their own     |

No setting names a Meta app, a number, a token or a verify token: each comes with the app a person brings and is kept encrypted with its installation. Keep every value in a password manager until it reaches `.env` (development) or the Secret; never paste one into an issue, a chat, a commit or the shell's history.

## Development

```bash
npm install
npm run fetch:agent-runtimes   # standalone clone only: agent-runtimes' lib/portable, pinned in package.json
npm run dev                    # all roles in one process, in memory
npm test                       # memory; Solr too with DATALAYER_SOLR_TEST_URL
npm run check                  # format, lint, types, the bundle gate, tests, the bundle
```

The Solr tests make a throwaway collection per test file (`test_whatsapp_*`) from a configset already uploaded to a SolrCloud: point `DATALAYER_SOLR_TEST_URL` at a local one, never a cluster's (`DATALAYER_SOLR_TEST_USERNAME` and `DATALAYER_SOLR_TEST_PASSWORD` when it asks for them).

```bash
DATALAYER_SOLR_TEST_URL=http://localhost:8983/solr DATALAYER_SOLR_TEST_CONFIGSET=whatsapp-conf npm test
```

## Storage

Everything the service keeps is in one Solr collection (`whatsapp`, from the platform's configset), one document per object: `type_s` its kind, `uid` a ULID the service mints, `id` made by Solr, the object whole in `record_stored` (secrets as encrypted by `SecretCipher`), and only the fields searched, sorted or purged on beside it (an installation's `app_id_s`, by which a webhook finds it). The kinds and their natural keys (`key_s`): `message_status` (the message id's hash), `chat` (number, person or group), `hold` (chat, kind, reference), `template` (account, name), `message_count` (number, month, category), `installation` (account, number), `approval_card` (chat, approval), `group` (number, ref); the queue's `job`, `claim` (`ingress:<key>` and the account events' claims), `job_replay` and `payload_access`, and the quota counts' `usage` (key and hour).

Solr makes the only unique field, `id`, so a natural key is kept unique by a lock: every write of a keyed record runs under its key's lease lock (a fixed set of `lock` documents taken with optimistic concurrency on their `_version_`, held 15 seconds at most), where it reads, checks and writes back. A turn taken only when free, a status that never steps back, a count, a claim taken once and what must stay unique beside a key (an installation's host, a group's Meta id) are decided under it. The queue claims a job by its `_version_`, renews its lease while worked, retries it with backoff, makes it dead after five attempts and takes it back when its worker stopped for seven minutes (longer than the five a turn's claim lasts, so the worker that takes the job back finds the chat free). One worker works many jobs side by side (`src/placement.ts`): turns take at most `DATALAYER_WHATSAPP_WORKER_TURNS` places; deliveries, words such as `stop`, an approval's buttons and Meta's account and group events have eight of their own, so an approval is shown, and decided, while the turn that waits for it runs, however many turns run. The questions of one chat or group, and the deliveries about one approval, run one at a time in the order they came, across workers: a second question is answered after the first. On `SIGTERM` the worker claims nothing more and waits up to 50 seconds for what runs (the pod has 60); a job not finished is taken back by another worker. The lock documents are made at first start; nothing is migrated.

## Image

`make image` builds from a clean export of `HEAD` (`git archive`), never the working tree; `make push` pushes and inspects the manifest. Bump `VERSION` in the `Makefile` for every push; a pushed tag is never overwritten.

## The core1 and run1 hosts

Datalayer's planes are now served at `core1.datalayer.run` (core: IAM) and `run1.datalayer.run` (runtimes and AI); `prod1` and `r1` are no longer served. The bot keeps its own host, `whatsapp.datalayer.run`, so its endpoint is unchanged. The app's settings in the Meta app dashboard that still name `prod1` or `r1` (an OAuth redirect, a link) are to be taken over later.
