##──────────────────────────────────────────────────────────────────────────────
## Microservices Kubernetes — Makefile
##──────────────────────────────────────────────────────────────────────────────
## Usage:
##   make help          Show this help
##   make build         Build all Docker images
##   make push          Push images to registry
##   make deploy        Deploy to Kubernetes (all resources)
##   make destroy       Remove all K8s resources
##   make dev           Start local docker-compose stack
##   make dev-down      Stop local docker-compose stack

REGISTRY     ?= ghcr.io/YOUR_GITHUB_USERNAME
TAG          ?= latest
NAMESPACE    ?= microservices
KUBECTL      := kubectl -n $(NAMESPACE)
PLATFORM     ?= linux/arm64

SERVICES := api-gateway frontend auth-service user-service product-service order-service \
            payment-service inventory-service cart-service notification-service search-service

##──────────────────────────────────────────────────────────────────────────────
.PHONY: help
help: ## Show available targets
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | \
	  awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-25s\033[0m %s\n", $$1, $$2}'

##── Docker ────────────────────────────────────────────────────────────────────
.PHONY: setup-buildx
setup-buildx: ## Create and use a multi-arch buildx builder
	docker buildx create --name multiarch --use 2>/dev/null || docker buildx use multiarch
	docker buildx inspect --bootstrap

.PHONY: build
build: ## Build all Docker images (multi-arch, push to registry)
	@for svc in $(SERVICES); do \
	  echo "▶ Building $$svc..."; \
	  docker buildx build --platform $(PLATFORM) --push \
	    -t $(REGISTRY)/$$svc:$(TAG) ./services/$$svc; \
	done

.PHONY: build-service
build-service: ## Build single service: make build-service SERVICE=auth-service
	docker buildx build --platform $(PLATFORM) --push \
	  -t $(REGISTRY)/$(SERVICE):$(TAG) ./services/$(SERVICE)

.PHONY: push
push: ## Push all images (already pushed by buildx; use build target instead)
	@echo "Images are pushed during build with buildx. Run: make build"

.PHONY: build-push
build-push: setup-buildx build ## Build and push all images (ARM64 for OCI free tier)

##── Local Development ─────────────────────────────────────────────────────────
.PHONY: dev
dev: ## Start full local stack (docker-compose)
	docker compose up -d
	@echo ""
	@echo "✅ Stack started!"
	@echo "  Frontend:      http://localhost:8080"
	@echo "  API Gateway:   http://localhost:3000"
	@echo "  RabbitMQ UI:   http://localhost:15672  (guest/guest)"
	@echo "  MailHog UI:    http://localhost:8025"

.PHONY: dev-down
dev-down: ## Stop local stack
	docker compose down

.PHONY: dev-clean
dev-clean: ## Stop local stack and remove volumes
	docker compose down -v

.PHONY: dev-logs
dev-logs: ## Follow logs (all services)
	docker compose logs -f

.PHONY: dev-ps
dev-ps: ## Show container status
	docker compose ps

##── Kubernetes Deployment ─────────────────────────────────────────────────────
.PHONY: ns
ns: ## Create namespace
	kubectl apply -f k8s/namespace/namespace.yaml

.PHONY: secrets
secrets: ## Apply secrets (update values first!)
	kubectl apply -f k8s/secrets/app-secrets.yaml

.PHONY: configmaps
configmaps: ## Apply ConfigMaps
	kubectl apply -f k8s/configmaps/app-config.yaml

.PHONY: infra
infra: ## Deploy infrastructure (MongoDB, Redis, RabbitMQ)
	kubectl apply -f k8s/infrastructure/

.PHONY: services
services: ## Deploy all microservices
	kubectl apply -f k8s/deployments/

.PHONY: ingress
ingress: ## Deploy Ingress
	kubectl apply -f k8s/ingress/

.PHONY: hpa
hpa: ## Apply HorizontalPodAutoscalers
	kubectl apply -f k8s/hpa/

.PHONY: netpol
netpol: ## Apply NetworkPolicies
	kubectl apply -f k8s/networkpolicies/

.PHONY: create-pull-secret
create-pull-secret: ## Create ghcr.io imagePullSecret (run once): make create-pull-secret GHCR_USER=myuser GHCR_TOKEN=ghp_xxx
	kubectl create secret docker-registry ghcr-pull-secret \
	  --docker-server=ghcr.io \
	  --docker-username=$(GHCR_USER) \
	  --docker-password=$(GHCR_TOKEN) \
	  -n $(NAMESPACE) --dry-run=client -o yaml | kubectl apply -f -

.PHONY: deploy
deploy: ns configmaps secrets infra services ingress hpa netpol ## Full deploy to Kubernetes
	@echo ""
	@echo "✅ Deployment complete! Checking rollout status..."
	@for svc in $(SERVICES); do \
	  echo "  $$svc:"; \
	  kubectl rollout status deployment/$$svc -n $(NAMESPACE) --timeout=120s; \
	done

.PHONY: deploy-update
deploy-update: build-push services ## Rebuild images, push, and rolling-update deployments
	@for svc in $(SERVICES); do \
	  kubectl rollout restart deployment/$$svc -n $(NAMESPACE); \
	done

##── Operations ────────────────────────────────────────────────────────────────
.PHONY: status
status: ## Show all pod/service status
	@echo "=== Pods ==="
	$(KUBECTL) get pods -o wide
	@echo ""
	@echo "=== Services ==="
	$(KUBECTL) get services
	@echo ""
	@echo "=== HPAs ==="
	$(KUBECTL) get hpa

.PHONY: logs
logs: ## Tail logs for a service: make logs SERVICE=auth-service
	$(KUBECTL) logs -l app=$(SERVICE) --tail=100 -f

.PHONY: health
health: ## Check /health for all services
	@for svc in $(SERVICES); do \
	  echo -n "  $$svc: "; \
	  kubectl exec -n $(NAMESPACE) deploy/$$svc -- wget -qO- http://localhost/health 2>/dev/null | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('status','?'))" 2>/dev/null || echo "unreachable"; \
	done

.PHONY: port-forward
port-forward: ## Port-forward API gateway to localhost:3000
	$(KUBECTL) port-forward svc/api-gateway 3000:80

.PHONY: scale
scale: ## Scale a deployment: make scale SERVICE=product-service REPLICAS=4
	$(KUBECTL) scale deployment/$(SERVICE) --replicas=$(REPLICAS)

.PHONY: rollback
rollback: ## Rollback last deploy: make rollback SERVICE=auth-service
	$(KUBECTL) rollout undo deployment/$(SERVICE)

##── Destroy ───────────────────────────────────────────────────────────────────
.PHONY: destroy
destroy: ## Remove all K8s resources (keeps namespace)
	kubectl delete -f k8s/deployments/ --ignore-not-found
	kubectl delete -f k8s/infrastructure/ --ignore-not-found
	kubectl delete -f k8s/ingress/ --ignore-not-found
	kubectl delete -f k8s/hpa/ --ignore-not-found
	kubectl delete -f k8s/networkpolicies/ --ignore-not-found
	kubectl delete -f k8s/configmaps/ --ignore-not-found
	kubectl delete -f k8s/secrets/ --ignore-not-found

.PHONY: destroy-all
destroy-all: ## Remove everything including namespace and PVCs
	kubectl delete namespace $(NAMESPACE) --ignore-not-found

##── Utilities ─────────────────────────────────────────────────────────────────
.PHONY: lint-k8s
lint-k8s: ## Lint K8s manifests with kubeval
	find k8s -name '*.yaml' -exec kubeval {} \;

.PHONY: generate-secrets
generate-secrets: ## Generate random secrets and print as kubectl command
	@echo "kubectl create secret generic app-secrets \\"
	@echo "  --from-literal=JWT_SECRET=$$(openssl rand -hex 32) \\"
	@echo "  --from-literal=JWT_REFRESH_SECRET=$$(openssl rand -hex 32) \\"
	@echo "  --from-literal=MONGO_ROOT_PASSWORD=$$(openssl rand -hex 16) \\"
	@echo "  --from-literal=MONGO_ROOT_USERNAME=admin \\"
	@echo "  --from-literal=RABBITMQ_DEFAULT_PASS=$$(openssl rand -hex 16) \\"
	@echo "  --from-literal=RABBITMQ_DEFAULT_USER=admin \\"
	@echo "  --from-literal=STRIPE_SECRET_KEY=sk_test_REPLACE_ME \\"
	@echo "  -n $(NAMESPACE)"
