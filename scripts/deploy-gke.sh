#!/usr/bin/env bash
# =============================================================================
# Deploy all microservices to Google GKE
# Prerequisites:
#   1. Run scripts/setup-gke.sh
#   2. Build and push images: make build-push
#      (requires: echo TOKEN | docker login ghcr.io -u congchien0104 --password-stdin)
# =============================================================================
set -euo pipefail

GITHUB_USERNAME="congchien0104"
GITHUB_TOKEN="${GITHUB_TOKEN:-}"
NAMESPACE="microservices"

if [[ -z "$GITHUB_TOKEN" ]]; then
  echo "ERROR: Export your GitHub token first:"
  echo "  export GITHUB_TOKEN=ghp_xxxx   (needs read:packages scope)"
  exit 1
fi

echo "========================================================"
echo "  Deploying to GKE — namespace: $NAMESPACE"
echo "  Image registry: ghcr.io/$GITHUB_USERNAME"
echo "========================================================"

# ── 1. Namespace ──────────────────────────────────────────────────────────────
echo ""
echo "[1/7] Creating namespace..."
kubectl apply -f k8s/namespace/namespace.yaml

# ── 2. ghcr.io pull secret ────────────────────────────────────────────────────
echo ""
echo "[2/7] Creating ghcr.io pull secret..."
kubectl create secret docker-registry ghcr-pull-secret \
  --docker-server=ghcr.io \
  --docker-username="$GITHUB_USERNAME" \
  --docker-password="$GITHUB_TOKEN" \
  -n "$NAMESPACE" \
  --dry-run=client -o yaml | kubectl apply -f -

# ── 3. ConfigMaps and Secrets ─────────────────────────────────────────────────
echo ""
echo "[3/7] Applying ConfigMaps and Secrets..."
kubectl apply -f k8s/configmaps/app-config.yaml
kubectl apply -f k8s/secrets/app-secrets.yaml

# ── 4. Infrastructure ─────────────────────────────────────────────────────────
echo ""
echo "[4/7] Deploying infrastructure (MongoDB, Redis, RabbitMQ)..."
kubectl apply -f k8s/infrastructure/
echo "  Waiting for infrastructure to be ready..."
kubectl rollout status deployment/mongodb  -n "$NAMESPACE" --timeout=180s
kubectl rollout status deployment/redis    -n "$NAMESPACE" --timeout=120s
kubectl rollout status deployment/rabbitmq -n "$NAMESPACE" --timeout=180s

# ── 5. Microservices ──────────────────────────────────────────────────────────
echo ""
echo "[5/7] Deploying microservices..."
kubectl apply -f k8s/deployments/

SERVICES="api-gateway auth-service user-service product-service order-service \
          payment-service inventory-service cart-service notification-service search-service"

echo "  Waiting for rollout..."
for svc in $SERVICES; do
  echo -n "    $svc ... "
  kubectl rollout status "deployment/$svc" -n "$NAMESPACE" --timeout=180s
done

# ── 6. NetworkPolicies, HPA, Ingress ──────────────────────────────────────────
echo ""
echo "[6/7] Applying NetworkPolicies, HPA, and Ingress..."
kubectl apply -f k8s/networkpolicies/
kubectl apply -f k8s/hpa/
kubectl apply -f k8s/ingress/

# ── 7. Status ─────────────────────────────────────────────────────────────────
echo ""
echo "[7/7] Cluster status..."
echo ""
echo "=== Pods ==="
kubectl get pods -n "$NAMESPACE"

echo ""
echo "=== Services ==="
kubectl get svc -n "$NAMESPACE"

INGRESS_IP=$(kubectl -n ingress-nginx get svc ingress-nginx-controller \
  -o jsonpath='{.status.loadBalancer.ingress[0].ip}' 2>/dev/null || echo "pending")

echo ""
echo "========================================================"
echo "  Deployment complete!"
echo ""
echo "  Ingress IP: $INGRESS_IP"
echo ""
echo "  Quick test (no domain needed):"
echo "  kubectl port-forward svc/api-gateway 3000:80 -n $NAMESPACE"
echo "  curl http://localhost:3000/health"
echo ""
echo "  Or test via ingress IP directly:"
echo "  curl -H 'Host: api.shop.example.com' http://$INGRESS_IP/"
echo "========================================================"
