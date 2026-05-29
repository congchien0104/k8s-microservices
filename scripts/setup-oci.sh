#!/usr/bin/env bash
# =============================================================================
# Oracle Cloud Free Tier — OKE cluster setup guide
# Run each section step by step. Prerequisites must be done in the OCI Console.
# =============================================================================
set -euo pipefail

# ──────────────────────────────────────────────────────────────────────────────
# STEP 0 — Prerequisites (do these once, manually)
# ──────────────────────────────────────────────────────────────────────────────
#
# 1. Create a free Oracle Cloud account at cloud.oracle.com
#    (needs a credit card for verification, but you are NOT charged)
#
# 2. In the OCI Console → Identity → Compartments → Create a compartment
#    e.g. name: "k8s-free" — note the Compartment OCID
#
# 3. Install the OCI CLI:
#    bash -c "$(curl -L https://raw.githubusercontent.com/oracle/oci-cli/master/scripts/install/install.sh)"
#
# 4. Configure the CLI:
#    oci setup config
#    (follow prompts — you need your tenancy OCID, user OCID, region from the console)
#
# 5. Install kubectl if not already installed:
#    curl -LO "https://dl.k8s.io/release/$(curl -sL https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"
#    chmod +x kubectl && sudo mv kubectl /usr/local/bin/

# ──────────────────────────────────────────────────────────────────────────────
# STEP 1 — Set your values
# ──────────────────────────────────────────────────────────────────────────────
COMPARTMENT_ID="ocid1.compartment.oc1..REPLACE_ME"   # your compartment OCID
REGION="us-ashburn-1"                                  # or your nearest free-tier region
CLUSTER_NAME="microservices-free"
K8S_VERSION="v1.30.1"                                  # check latest with: oci ce cluster list-supported-kubernetes-versions

echo "==> Using compartment: $COMPARTMENT_ID"
echo "==> Region: $REGION"

# ──────────────────────────────────────────────────────────────────────────────
# STEP 2 — Create VCN (Virtual Cloud Network) via Quick Start in console
# ──────────────────────────────────────────────────────────────────────────────
#
# OCI Console → Networking → Virtual Cloud Networks → "Start VCN Wizard"
# Choose "Create VCN with Internet Connectivity"
# Name: microservices-vcn
# Leave defaults and click Create.
# Note the VCN OCID and the two subnet OCIDs (public & private).

VCN_ID="ocid1.vcn.oc1..REPLACE_ME"
PUBLIC_SUBNET_ID="ocid1.subnet.oc1..REPLACE_ME"    # for load balancer
PRIVATE_SUBNET_ID="ocid1.subnet.oc1..REPLACE_ME"   # for worker nodes

# ──────────────────────────────────────────────────────────────────────────────
# STEP 3 — Create the OKE Cluster
# ──────────────────────────────────────────────────────────────────────────────
echo ""
echo "==> Creating OKE cluster (management plane — this is free)..."
CLUSTER_OCID=$(oci ce cluster create \
  --compartment-id "$COMPARTMENT_ID" \
  --name "$CLUSTER_NAME" \
  --kubernetes-version "$K8S_VERSION" \
  --vcn-id "$VCN_ID" \
  --service-lb-subnet-ids "[\"$PUBLIC_SUBNET_ID\"]" \
  --endpoint-subnet-id "$PUBLIC_SUBNET_ID" \
  --endpoint-public-ip-enabled true \
  --query 'data.id' \
  --raw-output 2>/dev/null || echo "")

if [[ -z "$CLUSTER_OCID" ]]; then
  echo "ERROR: Cluster creation failed or already exists. Check OCI Console."
  echo "      Alternatively create the cluster in the Console:"
  echo "      Developer Services → Kubernetes Clusters (OKE) → Create Cluster"
  echo "      Choose 'Quick Create' and select 'Free shape' (VM.Standard.A1.Flex)"
  exit 1
fi

echo "Cluster OCID: $CLUSTER_OCID"
echo "Waiting for cluster to be ACTIVE (this takes 5-10 minutes)..."
oci ce cluster get --cluster-id "$CLUSTER_OCID" \
  --query 'data."lifecycle-state"' --raw-output

# ──────────────────────────────────────────────────────────────────────────────
# STEP 4 — Create Node Pool (ARM A1.Flex — always free)
# ──────────────────────────────────────────────────────────────────────────────
# Free tier: up to 4 VMs using VM.Standard.A1.Flex with 1 OCPU + 6 GB RAM each
# We create 3 nodes (3 OCPU, 18 GB RAM) to have room for all services

echo ""
echo "==> Creating ARM node pool (free tier)..."
oci ce node-pool create \
  --cluster-id "$CLUSTER_OCID" \
  --compartment-id "$COMPARTMENT_ID" \
  --name "free-arm-pool" \
  --kubernetes-version "$K8S_VERSION" \
  --node-shape "VM.Standard.A1.Flex" \
  --node-shape-config '{"ocpus": 1, "memoryInGBs": 6}' \
  --node-image-name "Oracle-Linux-8.9-aarch64-2024.05.31-0" \
  --size 3 \
  --placement-configs "[{\"availabilityDomain\": \"$(oci iam availability-domain list --compartment-id $COMPARTMENT_ID --query 'data[0].name' --raw-output)\", \"subnetId\": \"$PRIVATE_SUBNET_ID\"}]"

echo ""
echo "==> Node pool creation started. Wait 10-15 minutes for nodes to be READY."
echo "    Monitor: OCI Console → Developer Services → OKE → $CLUSTER_NAME → Node Pools"

# ──────────────────────────────────────────────────────────────────────────────
# STEP 5 — Configure kubectl
# ──────────────────────────────────────────────────────────────────────────────
echo ""
echo "==> Downloading kubeconfig..."
oci ce cluster create-kubeconfig \
  --cluster-id "$CLUSTER_OCID" \
  --file "$HOME/.kube/config" \
  --region "$REGION" \
  --token-version 2.0.0 \
  --kube-endpoint PUBLIC_ENDPOINT

echo ""
echo "==> Verifying cluster access..."
kubectl get nodes

echo ""
echo "=========================================="
echo "  OKE cluster is ready!"
echo "  Next: run   bash scripts/deploy-oci.sh"
echo "=========================================="
