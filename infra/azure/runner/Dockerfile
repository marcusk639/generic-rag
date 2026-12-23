# syntax=docker/dockerfile:1
#
# rag-ci-runner: the in-VNet GitHub Actions runner (D-43), run as the
# Container Apps job rag-ci-runner (infra/azure/terraform/modules/ci-runner).
# Tools match CI: Terraform 1.17.3 (ci.yml), Node 22 and pnpm 9.12.0
# (packageManager, ci.yml), Azure CLI 2.90 or newer (runbook section 2).
# Every download is pinned and checked against the checksum its publisher
# lists; the Azure CLI comes from Microsoft's signed apt repository, whose key
# is checked against its published fingerprint. No Docker: on this runner the
# images are built by ACR Tasks on the registry's agent pool (D-44).
#
#   docker build --platform linux/amd64 -t <acr>/rag-ci-runner:<tag> infra/azure/runner
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09

# https://github.com/actions/runner/releases (SHA-256 in the release notes)
ARG RUNNER_VERSION=2.339.1
ARG RUNNER_SHA256=54f810059f43463d2caf9d57fec2fc04fab8f57fd207c6d77be57ff7f07ba11f
# https://releases.hashicorp.com/terraform/1.17.3/terraform_1.17.3_SHA256SUMS
ARG TERRAFORM_VERSION=1.17.3
ARG TERRAFORM_SHA256=c020da3e2b9e6ab1484119034bfe4233aa2b1669fc10e2455edded020ccd0510
# https://nodejs.org/dist/v22.24.0/SHASUMS256.txt
ARG NODE_VERSION=22.24.0
ARG NODE_SHA256=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
ARG PNPM_VERSION=9.12.0
ARG AZURE_CLI_VERSION=2.94.1-1~noble
# Microsoft (Release signing) <gpgsecurity@microsoft.com>
ARG MICROSOFT_REPO_FINGERPRINT=BC528686B50D79E339D3721CEB3E94ADBE1229CF

SHELL ["/bin/bash", "-o", "pipefail", "-c"]
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl git gnupg jq openssl unzip xz-utils \
  && rm -rf /var/lib/apt/lists/*

# Azure CLI from Microsoft's apt repository, key fingerprint checked first.
RUN curl -fsSL https://packages.microsoft.com/keys/microsoft.asc -o /tmp/microsoft.asc \
  && test "$(gpg --show-keys --with-colons /tmp/microsoft.asc | awk -F: '$1 == "fpr" { print $10; exit }')" = "${MICROSOFT_REPO_FINGERPRINT}" \
  && install -d -m 0755 /etc/apt/keyrings \
  && gpg --dearmor -o /etc/apt/keyrings/microsoft.gpg /tmp/microsoft.asc \
  && rm /tmp/microsoft.asc \
  && printf 'Types: deb\nURIs: https://packages.microsoft.com/repos/azure-cli/\nSuites: noble\nComponents: main\nArchitectures: amd64\nSigned-by: /etc/apt/keyrings/microsoft.gpg\n' \
    > /etc/apt/sources.list.d/azure-cli.sources \
  && apt-get update \
  && apt-get install -y --no-install-recommends "azure-cli=${AZURE_CLI_VERSION}" \
  && rm -rf /var/lib/apt/lists/* \
  && az version --output none

RUN curl -fsSL -o /tmp/terraform.zip \
    "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/terraform_${TERRAFORM_VERSION}_linux_amd64.zip" \
  && echo "${TERRAFORM_SHA256}  /tmp/terraform.zip" | sha256sum -c - \
  && unzip -q /tmp/terraform.zip terraform -d /usr/local/bin \
  && rm /tmp/terraform.zip \
  && terraform version

RUN useradd --create-home --shell /bin/bash runner

# Node in /opt/node, owned by the runner user, so a workflow's
# `corepack enable` can write its shims next to node.
RUN curl -fsSL -o /tmp/node.tar.xz \
    "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
  && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
  && install -d -o runner -g runner /opt/node \
  && tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 --no-same-owner \
  && chown -R runner:runner /opt/node \
  && rm /tmp/node.tar.xz
ENV PATH=/opt/node/bin:$PATH \
  COREPACK_HOME=/opt/corepack \
  COREPACK_ENABLE_DOWNLOAD_PROMPT=0

# The runner and the native libraries it needs (its own installdependencies.sh).
RUN curl -fsSL -o /tmp/runner.tar.gz \
    "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz" \
  && echo "${RUNNER_SHA256}  /tmp/runner.tar.gz" | sha256sum -c - \
  && install -d -o runner -g runner /home/runner/actions-runner \
  && tar -xzf /tmp/runner.tar.gz -C /home/runner/actions-runner \
  && rm /tmp/runner.tar.gz \
  && /home/runner/actions-runner/bin/installdependencies.sh \
  && rm -rf /var/lib/apt/lists/* \
  && chown -R runner:runner /home/runner/actions-runner

COPY --chmod=0755 entrypoint.sh /usr/local/bin/rag-runner-entrypoint
# The job-started hook (ACTIONS_RUNNER_HOOK_JOB_STARTED, set by Terraform):
# outside the runner directory, as GitHub asks, and root-owned so a job running
# as `runner` cannot change it.
COPY --chmod=0755 job-started.sh /opt/rag-runner/job-started.sh

RUN install -d -o runner -g runner "${COREPACK_HOME}"

USER runner
# corepack checks pnpm's npm registry signature before activating it.
RUN corepack enable \
  && corepack prepare "pnpm@${PNPM_VERSION}" --activate \
  && node --version \
  && pnpm --version

WORKDIR /home/runner/actions-runner
ENTRYPOINT ["/usr/local/bin/rag-runner-entrypoint"]
