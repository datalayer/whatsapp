.PHONY: check image push

# The image's tag: bump it for every push, never overwrite a pushed tag.
# 0.1.0: the webhook ingress, install, removal, the 1:1 turn, deliveries,
#        approvals and the window keeper (whatsapp 9d9cba2, agent-runtimes 1.5.84).
# 0.1.0: pushed 22 October 2026 (sha256:83ce234dabaa…), pinned in up.sh datalayer_whatsapp.
# 0.1.1: install without Meta's account and number in the signup message (debug_token), numbers
#        kept on the WhatsApp Business app (coexistence), the business's privacy page kept
#        (migration 005), unlink and forget naming what they leave (181c11a, 0cee3c0).
# 0.1.2: a refused install step logs which step and Meta's codes (c4672bd).
# 0.1.3: connect with the business's own Meta app (per-installation webhook, app secret kept),
#        a number already on the Cloud API not registered again (4c711a6, a1ee140).
# 0.1.4: one way to connect a number, each application's own Meta app; Datalayer has no Meta app
#        (no app id, secret or verify token; a chart-generated verify secret) (3eafc54).
# 0.1.5: groups (create, invite link, on/off, answer when named) and the Official Business Account status
#        and request from the card; migration 008 (1b5b911).
# 0.1.6: help says where a person ends their links without the phone, Settings → WhatsApp (bc33413).
# 0.1.7: the business account the card names (waba_id), when the token's grant names none (83d5e12).
# 0.1.8: notice templates whose body neither starts nor ends with its variable (Meta's 2388299).
# 0.1.9: a message Meta did not deliver logged with Meta's code (message.failed).
# 0.1.10: a person addressed by their BSUID in `recipient`, not `to` (Meta's 131026 undeliverable).
# 0.1.11: the bind asserts the provider — always `custom`, with the Meta app's id (agent-runtimes 1.5.88;
#         ai-agents 0.0.94 refuses a bind without it).
# 0.1.12: a company's sign-in shown in the chat, the turn going on (WA-42, e928f87); voice notes heard
#         as the person by Datalayer's speech service, quoted back and asked (WA-18, 95eda03; needs speech:0.0.16).
# 0.1.13: deliveries under Datalayer's own key — the delivery secret kept with its key and version, a push
#         naming the key kept, a keyless secret accepted until 31 December 2026 only, the webhook registered
#         again when Datalayer asks (agent-runtimes 1.6.34's DeliveryRenewal; needs ai-agents 0.0.135).
# 0.1.14: v0.2.0 — the store, the queue, quotas and dead letters in the cluster's Solr collection `whatsapp`
#        (src/solr/), PostgreSQL gone: no migrations, DATALAYER_SOLR_* in place of DATABASE_URL; a session
#        uid is the runtime's ULID (8e446b9); agent-runtimes 1.6.41.
# 0.1.15: any agent shipped to one group or to any group (agent-runtimes 1.14.20's portable hosts:
#        resolveApplication, the any-channel deployment, not-shipped-here; a group is the number's channel,
#        a 1:1 chat direct); a group nobody answers says why once a day; hosts at /agents/hosts.
# 0.1.16: brought apps only — no verify secret, each app at /whatsapp/apps/<app id>/events with the verify token its person chose; a sentence names the number that says it
#        (agent-runtimes 1.14.26: quotaWords and renderApproval take the host's name for its app).
# 0.1.17: many jobs side by side — DATALAYER_WHATSAPP_WORKER_TURNS (16) replaces DATALAYER_WHATSAPP_WORKERS; deliveries,
# words and buttons in places of their own, a chat's questions in order.
VERSION ?= 0.1.18
REGISTRY ?= $(DATALAYER_DOCKER_REGISTRY)
EXPORT := $(HOME)/.cache/whatsapp-export-$(shell git rev-parse --short HEAD)

# Built from a clean export of HEAD (git archive), never the working tree.
image:
	@test -n "$(REGISTRY)" || { echo "DATALAYER_DOCKER_REGISTRY is not set." >&2; exit 1; }
	@if docker manifest inspect $(REGISTRY)/whatsapp:$(VERSION) >/dev/null 2>&1; then \
		echo "whatsapp:$(VERSION) is already pushed: bump VERSION." >&2; exit 1; fi
	rm -rf $(EXPORT) && mkdir -p $(EXPORT)
	git archive HEAD | tar -x -C $(EXPORT)
	docker build -t $(REGISTRY)/whatsapp:$(VERSION) $(EXPORT)

push:
	docker push $(REGISTRY)/whatsapp:$(VERSION)
	docker manifest inspect $(REGISTRY)/whatsapp:$(VERSION) >/dev/null

check:
	npm run check
