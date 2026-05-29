#!/usr/bin/env bash
# =============================================================================
# Google GKE Free Tier — cluster setup
# Sign in at: cloud.google.com with your Google account (congchien0104@gmail.com)
# $300 free credits valid for 90 days — no charge until you explicitly upgrade.
# =============================================================================
set -euo pipefail

# ──────────────────────────────────────────────────────────────────────────────
# STEP 0 — Install gcloud CLI (if not installed)
# ──────────────────────────────────────────────────────────────────────────────
# curl -O https://dl.google.com/dl/cloudsdk/channels/rapid/downloads/google-cloud-cli-linux-x86_64.tar.gz
# tar -xf google-cloud-cli-linux-x86_64.tar.gz
# ./google-cloud-sdk/install.sh
# source ~/.bashrc   (or open a new terminal)

# ──────────────────────────────────────────────────────────────────────────────
# STEP 1 — Set your values
# ──────────────────────────────────────────────────────────────────────────────
PROJECT_ID="microservices-free-50123"
REGION="us-central1"
ZONE="us-central1-a"
CLUSTER_NAME="microservices-cluster"
MACHINE_TYPE="e2-medium"    # 2 vCPU, 4 GB — covered by $300 credits
NODE_COUNT=2                # 2 nodes × 4 GB = 8 GB total (enough for all services)

echo "==> Project: $PROJECT_ID"

# ──────────────────────────────────────────────────────────────────────────────
# STEP 2 — Authenticate and create project
# ──────────────────────────────────────────────────────────────────────────────
echo ""
echo "[1/5] Authenticating with Google..."
gcloud auth login

echo ""
echo "[2/5] Creating project '$PROJECT_ID'..."
gcloud projects create "$PROJECT_ID" --name="Microservices Free" 2>/dev/null || \
  echo "  (project may already exist, continuing...)"

gcloud config set project "$PROJECT_ID"

echo "      Linking billing account (required even for free tier)..."
echo "      Go to: console.cloud.google.com/billing"
echo "      Link the free trial billing account to project: $PROJECT_ID"
echo "      Then press ENTER to continue..."
read -r

# Enable required APIs
echo ""
echo "[3/5] Enabling Kubernetes Engine API..."
gcloud services enable container.googleapis.com

# ──────────────────────────────────────────────────────────────────────────────
# STEP 3 — Create the GKE cluster
# ──────────────────────────────────────────────────────────────────────────────
echo ""
echo "[4/5] Creating GKE cluster (takes ~5 minutes)..."
gcloud container clusters create "$CLUSTER_NAME" \
  --zone "$ZONE" \
  --machine-type "$MACHINE_TYPE" \
  --num-nodes "$NODE_COUNT" \
  --disk-size 30 \
  --disk-type pd-standard \
  --no-enable-autoupgrade \
  --no-enable-autorepair \
  --workload-pool "${PROJECT_ID}.svc.id.goog"

# ──────────────────────────────────────────────────────────────────────────────
# STEP 4 — Configure kubectl
# ──────────────────────────────────────────────────────────────────────────────
echo ""
echo "[5/5] Configuring kubectl..."
gcloud container clusters get-credentials "$CLUSTER_NAME" --zone "$ZONE"

echo ""
echo "==> Cluster nodes:"
kubectl get nodes

# ──────────────────────────────────────────────────────────────────────────────
# STEP 5 — Install nginx-ingress-controller (one-time, via Helm)
# ──────────────────────────────────────────────────────────────────────────────
echo ""
echo "Installing nginx-ingress-controller..."

# Install Helm if not present
if ! command -v helm &>/dev/null; then
  curl https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 | bash
fi

helm repo add ingress-nginx https://kubernetes.github.io/ingress-nginx
helm repo update
helm upgrade --install ingress-nginx ingress-nginx/ingress-nginx \
  --namespace ingress-nginx \
  --create-namespace \
  --set controller.service.type=LoadBalancer

echo ""
echo "Waiting for nginx-ingress LoadBalancer IP (up to 3 minutes)..."
kubectl -n ingress-nginx rollout status deployment/ingress-nginx-controller --timeout=180s

INGRESS_IP=$(kubectl -n ingress-nginx get svc ingress-nginx-controller \
  -o jsonpath='{.status.loadBalancer.ingress[0].ip}' 2>/dev/null || echo "pending")

echo ""
echo "========================================================"
echo "  GKE cluster is ready!"
echo ""
echo "  Ingress external IP: $INGRESS_IP"
echo "  (Update k8s/ingress/ingress.yaml host, or use nip.io:)"
echo "  e.g. host: api.${INGRESS_IP}.nip.io"
echo ""
echo "  Next: run   bash scripts/deploy-gke.sh"
echo "========================================================"
