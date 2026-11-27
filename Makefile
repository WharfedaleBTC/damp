# DAMP on a local Wharfedale network. Start the network first:
#   cd ../wharfedale && make run
# The web app is in docker/compose.yml; it joins the network's Docker network.

COMPOSE := docker compose -f docker/compose.yml
NODE_COMPOSE := docker compose -f ../wharfedale/docker/compose.yml
WASM_PKG := apps/web/src/generated/damp-signer

.PHONY: help run stop clear logs ps publish registry wasm dev-config test e2e

help: ## List the targets
	@grep -E '^[a-z0-9-]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*## "} {printf "  make %-10s %s\n", $$1, $$2}'

run: ## Build and start the web app (http://localhost:8091)
	@docker network inspect wharfedale_default >/dev/null 2>&1 || { echo "Start the Wharfedale network first: cd ../wharfedale && make run"; exit 1; }
	$(COMPOSE) up -d --build

stop: ## Stop the web app; the registry is kept
	$(COMPOSE) down

clear: ## Stop and delete the registry
	$(COMPOSE) down -v

logs: ## Follow the logs
	$(COMPOSE) logs -f

ps: ## Show the services
	$(COMPOSE) ps

publish: ## Put a registry file in by hand (no checks): make publish FILE=<json> TO=<path the app shows>
	@test -n "$(FILE)" && test -n "$(TO)" || { echo "usage: make publish FILE=<downloaded json> TO=<deployments/<id>.json or policies/<id>/<hash>.json>"; exit 1; }
	sh docker/publish.sh "$(FILE)" "$(TO)"

registry: ## List the published registry files
	$(COMPOSE) exec -T damp-registry find /registry -type f

wasm: ## Build the signer's WebAssembly module into apps/web/src/generated (in Docker), for `pnpm dev`
	cd .. && docker build -f damp/docker/web.Dockerfile --target wasm-pkg --output type=local,dest=damp/$(WASM_PKG) .

dev-config: ## Copy the running app's config.json into apps/web/public, for `pnpm dev`
	$(COMPOSE) exec -T damp cat /usr/share/nginx/html/config.json > apps/web/public/config.json

test: ## Rust tests (the chain test runs DAMP on Wharfedale's consensus code, in-process)
	cargo test --workspace

e2e: ## Issue, transfer, blacklist and report against the running network (fresh keys, faucet-funded)
	@docker network inspect wharfedale_default >/dev/null 2>&1 || { echo "Start the Wharfedale network first: cd ../wharfedale && make run"; exit 1; }
	@mkdir -p target/e2e
	$(NODE_COMPOSE) exec -T node0 cat /net/faucet.json > target/e2e/faucet.json
	NODE_URL=http://127.0.0.1:18447 FAUCET_KEY=$(CURDIR)/target/e2e/faucet.json \
	  cargo test -p damp-report --test wharfedale_e2e -- --ignored --nocapture
