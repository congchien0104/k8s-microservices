#!/usr/bin/env bash
# =============================================================================
# Deploy all microservices to Oracle Cloud OKE (free tier)
# Run after: scripts/setup-oci.sh and pushing images with: make build-push
# =============================================================================
set -euo pipefail

# ──────────────────────────────────────────────────────────────────────────────
# Configuration — update these before running
# ──────────────────────────────────────────────────────────────────────────────
GITHUB_USERNAME="${GITHUB_USERNAME:-YOUR_GITHUB_USERNAME}"
GITHUB_TOKEN="${GITHUB_TOKEN:-}"   # export GITHUB_TOKEN=ghp_xxx before running
NAMESPACE="microservices"

if [[ "$GITHUB_USERNAME" == "YOUR_GITHUB_USERNAME" ]]; then
  echo "ERROR: Set GITHUB_USERNAME before running:"
  echo "  export GITHUB_USERNAME=your-github-username"
  exit 1
fi

if [[ -z "$GITHUB_TOKEN" ]]; then
  echo "ERROR: Set GITHUB_TOKEN before running:"
  echo "  export GITHUB_TOKEN=ghp_xxxx   (needs read:packages scope)"
  exit 1
fi

echo "=========================================="
echo "  Deploying to OKE — namespace: $NAMESPACE"
echo "  Image registry: ghcr.io/$GITHUB_USERNAME"
echo "=========================================="

# ──────────────────────────────────────────────────────────────────────────────
# STEP 1 — Namespace
# ──────────────────────────────────────────────────────────────────────────────
echo ""
echo "[1/7] Creating namespace..."
kubectl apply -f k8s/namespace/namespace.yaml

# ──────────────────────────────────────────────────────────────────────────────
# STEP 2 — ghcr.io image pull secret
# ──────────────────────────────────────────────────────────────────────────────
echo ""
echo "[2/7] Creating ghcr.io pull secret..."
kubectl create secret docker-registry ghcr-pull-secret \
  --docker-server=ghcr.io \
  --docker-username="$GITHUB_USERNAME" \
  --docker-password="$GITHUB_TOKEN" \
  -n "$NAMESPACE" \
  --dry-run=client -o yaml | kubectl apply -f -

# ──────────────────────────────────────────────────────────────────────────────
# STEP 3 — ConfigMaps and Secrets
# ──────────────────────────────────────────────────────────────────────────────
echo ""
echo "[3/7] Applying ConfigMaps and Secrets..."
kubectl apply -f k8s/configmaps/app-config.yaml
kubectl apply -f k8s/secrets/app-secrets.yaml

# ──────────────────────────────────────────────────────────────────────────────
# STEP 4 — Infrastructure (MongoDB, Redis, RabbitMQ)
# ──────────────────────────────────────────────────────────────────────────────
echo ""
echo "[4/7] Deploying infrastructure (MongoDB, Redis, RabbitMQ)..."
kubectl apply -f k8s/infrastructure/
echo "Waiting for infrastructure to be ready..."
kubectl rollout status deployment/mongodb  -n "$NAMESPACE" --timeout=120s
kubectl rollout status deployment/redis    -n "$NAMESPACE" --timeout=120s
kubectl rollout status deployment/rabbitmq -n "$NAMESPACE" --timeout=180s

# ──────────────────────────────────────────────────────────────────────────────
# STEP 5 — Microservices
# ──────────────────────────────────────────────────────────────────────────────
echo ""
echo "[5/7] Deploying microservices..."
kubectl apply -f k8s/deployments/

SERVICES="api-gateway auth-service user-service product-service order-service \
          payment-service inventory-service cart-service notification-service search-service"

echo "Waiting for all services to roll out..."
for svc in $SERVICES; do
  echo -n "  $svc... "
  kubectl rollout status "deployment/$svc" -n "$NAMESPACE" --timeout=180s
done

# ──────────────────────────────────────────────────────────────────────────────
# STEP 6 — Network Policies, HPA, Ingress
# ──────────────────────────────────────────────────────────────────────────────
echo ""
echo "[6/7] Applying NetworkPolicies, HPA, and Ingress..."
kubectl apply -f k8s/networkpolicies/
kubectl apply -f k8s/hpa/
kubectl apply -f k8s/ingress/

# ──────────────────────────────────────────────────────────────────────────────
# STEP 7 — Get external IP / access info
# ──────────────────────────────────────────────────────────────────────────────
echo ""
echo "[7/7] Fetching cluster access info..."
echo ""
echo "=== Pods ==="
kubectl get pods -n "$NAMESPACE" -o wide

echo ""
echo "=== Services ==="
kubectl get svc -n "$NAMESPACE"

echo ""
echo "=== Ingress ==="
kubectl get ingress -n "$NAMESPACE"

LB_IP=$(kubectl get svc -n "$NAMESPACE" -l "app=api-gateway" \
  -o jsonpath='{.items[0].status.loadBalancer.ingress[0].ip}' 2>/dev/null || echo "pending")

echo ""
echo "=========================================="
echo "  Deployment complete!"
echo ""
echo "  Load Balancer IP: $LB_IP"
echo "  (If 'pending', wait 2-3 min and run:)"
echo "  kubectl get svc -n $NAMESPACE"
echo ""
echo "  Quick test (port-forward):"
echo "  kubectl port-forward svc/api-gateway 3000:80 -n $NAMESPACE"
echo "  curl http://localhost:3000/health"
echo "=========================================="
