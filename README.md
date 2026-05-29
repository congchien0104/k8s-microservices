# 🛒 E-Commerce Microservices on Kubernetes

A production-ready microservices architecture built with **Node.js + Express**, deployed on **Kubernetes**, backed by **MongoDB**, **Redis**, and **RabbitMQ**.

---

## 📐 Architecture

```
                          ┌─────────────────────────────────────────────────────────┐
                          │                  Kubernetes Cluster                      │
                          │                  Namespace: microservices                │
  Internet ──► Ingress ──►│                                                          │
                          │  ┌────────────────────────────────────────────────────┐ │
                          │  │               API Gateway :3000                    │ │
                          │  │  (Rate limiting · JWT Auth · Reverse Proxy)        │ │
                          │  └──┬──────┬──────┬──────┬──────┬──────┬──────┬──────┘ │
                          │     │      │      │      │      │      │      │          │
                          │  ┌──▼──┐ ┌─▼──┐ ┌▼────┐┌▼────┐┌▼────┐┌▼────┐┌▼────┐  │
                          │  │Auth │ │User│ │Prod.││Order││Pay. ││Inv. ││Cart │  │
                          │  │3001 │ │3002│ │3003 ││3004 ││3005 ││3006 ││3008 │  │
                          │  └──┬──┘ └─┬──┘ └──┬──┘└──┬──┘└──┬──┘└──┬──┘└──┬──┘  │
                          │     │      │       │      │      │      │      │         │
                          │  ┌──▼──┐ ┌─▼──────▼──────▼──────▼──────▼──────▼──┐     │
                          │  │     │ │            RabbitMQ :5672               │     │
                          │  │Notif│ │  (order_events, payment_events,         │     │
                          │  │3007 │ │   inventory_events, user_events)        │     │
                          │  └──┬──┘ └────────────────────────────────────────┘     │
                          │     │                                                     │
                          │  ┌──▼──────────────────────┐  ┌──────────┐             │
                          │  │     Search :3009         │  │  Redis   │             │
                          │  │  (text search + cache)   │  │  :6379   │             │
                          │  └─────────────────────────┘  └──────────┘             │
                          │                                                          │
                          │  ┌─────────────────────────────────────────────────┐    │
                          │  │              MongoDB :27017                      │    │
                          │  │  (auth_db · users_db · products_db · orders_db  │    │
                          │  │   payments_db · inventory_db · search_db ...)   │    │
                          │  └─────────────────────────────────────────────────┘    │
                          └─────────────────────────────────────────────────────────┘
```

---

## 🗂 Project Structure

```
k8s-microservices/
├── services/                      # 11 services including the storefront
│   ├── frontend/                  # Port 8080 — Simple dashboard to connect the stack
│   ├── api-gateway/               # Port 3000 — Entry point, JWT auth, rate limiting
│   ├── auth-service/              # Port 3001 — Login, register, JWT tokens
│   ├── user-service/              # Port 3002 — User profiles (MongoDB)
│   ├── product-service/           # Port 3003 — Product catalog (MongoDB)
│   ├── order-service/             # Port 3004 — Order lifecycle (MongoDB + RabbitMQ)
│   ├── payment-service/           # Port 3005 — Payments & refunds (MongoDB)
│   ├── inventory-service/         # Port 3006 — Stock management (MongoDB + RabbitMQ)
│   ├── notification-service/      # Port 3007 — Email/SMS via RabbitMQ events
│   ├── cart-service/              # Port 3008 — Shopping cart (Redis)
│   └── search-service/            # Port 3009 — Full-text search (MongoDB + Redis cache)
│
├── k8s/                           # Kubernetes manifests
│   ├── namespace/                 # Namespace definition
│   ├── configmaps/                # App configuration
│   ├── secrets/                   # Sensitive config (replace values before deploying!)
│   ├── infrastructure/            # MongoDB, Redis, RabbitMQ
│   ├── deployments/               # Service Deployments + ClusterIP Services
│   ├── ingress/                   # NGINX Ingress with TLS
│   ├── hpa/                       # HorizontalPodAutoscalers
│   └── networkpolicies/           # Zero-trust network policies
│
├── docker-compose.yml             # Local development stack
├── Makefile                       # Build / deploy shortcuts
└── README.md
```

---

## 🚀 Quick Start

### Local Development (Docker Compose)

```bash
# Start the full stack
make dev

# Or directly:
docker compose up -d

# View logs
docker compose logs -f api-gateway

# Stop
make dev-down
```

| Service       | URL                           |
|---------------|-------------------------------|
| Frontend      | http://localhost:8080         |
| API Gateway   | http://localhost:3000         |
| RabbitMQ UI   | http://localhost:15672        |
| MailHog (SMTP)| http://localhost:8025         |
| MongoDB       | mongodb://localhost:27017     |
| Redis         | redis://localhost:6379        |

---

### Deploy to Kubernetes

#### Prerequisites
```bash
kubectl version
helm version         # optional
docker version
```

#### 1. Build & push images

```bash
# Set your registry
export REGISTRY=your-docker-registry.io

make build   # Build all 10 images
make push    # Push to registry
# or combined:
make build-push
```

#### 2. Configure secrets

**Never commit real secrets!** Generate and apply them directly:

```bash
# Generate the kubectl command with random secrets:
make generate-secrets

# Copy the output and run it, e.g.:
kubectl create secret generic app-secrets \
  --from-literal=JWT_SECRET=$(openssl rand -hex 32) \
  --from-literal=JWT_REFRESH_SECRET=$(openssl rand -hex 32) \
  --from-literal=MONGO_ROOT_PASSWORD=$(openssl rand -hex 16) \
  --from-literal=MONGO_ROOT_USERNAME=admin \
  --from-literal=RABBITMQ_DEFAULT_PASS=$(openssl rand -hex 16) \
  --from-literal=RABBITMQ_DEFAULT_USER=admin \
  --from-literal=STRIPE_SECRET_KEY=sk_test_REPLACE_ME \
  -n microservices
```

#### 3. Update image references

Edit each `k8s/deployments/*.yaml` and replace `myregistry/` with your actual registry:

```bash
# Linux/macOS:
find k8s/deployments -name '*.yaml' -exec \
  sed -i 's|myregistry/|your-registry.io/|g' {} +
```

#### 4. Deploy everything

```bash
make deploy
```

This runs in order: namespace → configmaps → secrets → infrastructure → services → ingress → HPA → NetworkPolicies

#### 5. Verify

```bash
make status          # All pods + services + HPAs
make health          # Hit /health on every service
kubectl get pods -n microservices -w
```

---

## 🌐 API Reference

All requests go through the **API Gateway** at `http://api.shop.example.com` (or `localhost:3000` locally).

### Authentication

| Method | Path                      | Auth | Description              |
|--------|---------------------------|------|--------------------------|
| POST   | `/api/auth/register`      | ❌   | Register new user        |
| POST   | `/api/auth/login`         | ❌   | Login, get JWT tokens    |
| POST   | `/api/auth/refresh`       | ❌   | Refresh access token     |
| POST   | `/api/auth/logout`        | ❌   | Invalidate refresh token |

### Users

| Method | Path               | Auth | Description         |
|--------|--------------------|------|---------------------|
| GET    | `/api/users/:id`   | ✅   | Get user profile    |
| POST   | `/api/users`       | ✅   | Create user profile |
| PATCH  | `/api/users/:id`   | ✅   | Update profile      |
| DELETE | `/api/users/:id`   | ✅   | Deactivate user     |

### Products

| Method | Path                       | Auth | Description          |
|--------|----------------------------|------|----------------------|
| GET    | `/api/products`            | ❌   | List products        |
| GET    | `/api/products/categories` | ❌   | List categories      |
| GET    | `/api/products/:id`        | ❌   | Get product          |
| POST   | `/api/products`            | ✅   | Create product       |
| PATCH  | `/api/products/:id`        | ✅   | Update product       |
| DELETE | `/api/products/:id`        | ✅   | Delete product       |

### Cart

| Method | Path                                  | Auth | Description           |
|--------|---------------------------------------|------|-----------------------|
| GET    | `/api/cart/:userId`                   | ✅   | Get cart              |
| POST   | `/api/cart/:userId/items`             | ✅   | Add item to cart      |
| PATCH  | `/api/cart/:userId/items/:productId`  | ✅   | Update quantity       |
| DELETE | `/api/cart/:userId/items/:productId`  | ✅   | Remove item           |
| DELETE | `/api/cart/:userId`                   | ✅   | Clear cart            |
| GET    | `/api/cart/:userId/checkout-summary`  | ✅   | Cart totals + taxes   |

### Orders

| Method | Path                      | Auth | Description          |
|--------|---------------------------|------|----------------------|
| GET    | `/api/orders`             | ✅   | List my orders       |
| GET    | `/api/orders/:id`         | ✅   | Get order            |
| POST   | `/api/orders`             | ✅   | Create order         |
| PATCH  | `/api/orders/:id/status`  | ✅   | Update order status  |
| DELETE | `/api/orders/:id`         | ✅   | Cancel order         |

### Payments

| Method | Path                      | Auth | Description      |
|--------|---------------------------|------|------------------|
| POST   | `/api/payments/charge`    | ✅   | Process payment  |
| POST   | `/api/payments/:id/refund`| ✅   | Refund payment   |
| GET    | `/api/payments/:id`       | ✅   | Get payment      |

### Search

| Method | Path                      | Auth | Description           |
|--------|---------------------------|------|-----------------------|
| GET    | `/api/search?q=sneakers`  | ❌   | Full-text search      |
| GET    | `/api/search/suggestions` | ❌   | Autocomplete          |
| POST   | `/api/search/index`       | ✅   | Bulk re-index         |

---

## 📦 Example Workflow

```bash
# 1. Register a user
curl -X POST http://localhost:3000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{"email":"user@test.com","password":"SecurePass1!"}'

# 2. Login and save token
TOKEN=$(curl -s -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"user@test.com","password":"SecurePass1!"}' | jq -r '.accessToken')

# 3. Search for products
curl "http://localhost:3000/api/search?q=laptop&category=Electronics"

# 4. Add to cart
curl -X POST http://localhost:3000/api/cart/user123/items \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"productId":"prod_1","name":"Gaming Laptop","price":999.99,"quantity":1,"sku":"LAPTOP-001"}'

# 5. Place order
curl -X POST http://localhost:3000/api/orders \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"items":[{"productId":"prod_1","sku":"LAPTOP-001","name":"Gaming Laptop","quantity":1,"unitPrice":999.99}],"shippingAddress":{"street":"123 Main St","city":"Austin","state":"TX","zipCode":"78701","country":"US"}}'

# 6. Pay for the order
curl -X POST http://localhost:3000/api/payments/charge \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"orderId":"ORDER_ID_HERE","amount":1087.99,"method":"credit_card"}'
```

---

## 🔧 Operations

```bash
# Scale a service
make scale SERVICE=product-service REPLICAS=5

# Rolling restart
kubectl rollout restart deployment/product-service -n microservices

# Rollback
make rollback SERVICE=auth-service

# Tail logs
make logs SERVICE=order-service

# Port-forward API gateway locally
make port-forward
```

---

## 📊 Monitoring & Observability

Each service exposes:
- **`GET /health`** — liveness/readiness check
- **Prometheus annotations** — auto-scraped if `prometheus.io/scrape: "true"`
- **Structured JSON logs** — compatible with ELK/Loki

Recommended stack:
- **Prometheus + Grafana** — metrics dashboards
- **Loki + Promtail** — log aggregation
- **Jaeger / Tempo** — distributed tracing (add `opentelemetry-node` to services)

---

## 🔒 Security

| Feature                   | Implementation                               |
|---------------------------|----------------------------------------------|
| JWT Authentication        | 15-min access token + 7-day refresh token    |
| Password hashing          | bcrypt with cost factor 12                   |
| Rate limiting             | 100 req / 15 min per IP (gateway)            |
| Network isolation         | Kubernetes NetworkPolicies (zero-trust)      |
| Container security        | Non-root user, read-only filesystem          |
| Secrets management        | K8s Secrets (use Vault or Sealed Secrets)    |
| TLS                       | cert-manager + Let's Encrypt via Ingress     |
| Security headers          | Helmet.js + NGINX annotations                |

---

## 🏗 Production Checklist

- [ ] Replace `myregistry/` with your container registry
- [ ] Generate real secrets with `make generate-secrets`
- [ ] Update `ALLOWED_ORIGINS` in ConfigMap
- [ ] Replace `shop.example.com` in `k8s/ingress/ingress.yaml`
- [ ] Switch MongoDB Deployment → StatefulSet with replica set
- [ ] Switch Redis Deployment → Redis Sentinel or Redis Cluster
- [ ] Switch RabbitMQ Deployment → RabbitMQ Cluster Operator
- [ ] Add Prometheus + Grafana stack
- [ ] Configure cluster autoscaler
- [ ] Set up CI/CD pipeline (GitHub Actions / ArgoCD)
- [ ] Enable pod disruption budgets
- [ ] Configure backup for MongoDB and Redis PVCs

---

## 🛠 Tech Stack

| Layer        | Technology                          |
|--------------|-------------------------------------|
| Runtime      | Node.js 20 + Express 4              |
| Primary DB   | MongoDB 7.0                         |
| Cache / Cart | Redis 7.2                           |
| Messaging    | RabbitMQ 3.12 (topic exchanges)     |
| Container    | Docker + multi-stage Alpine builds  |
| Orchestration| Kubernetes 1.28+                    |
| Ingress      | NGINX Ingress Controller            |
| TLS          | cert-manager + Let's Encrypt        |
| Autoscaling  | HorizontalPodAutoscaler (HPA v2)    |
| Auth         | JWT (jsonwebtoken) + bcryptjs       |
