---
title: rag-system documentation index
status: current
last_verified: 2026-10-21
answers: Which doc answers which question, what each live doc covers, and the rules for reading and changing docs/.
read_when: Always first — before reading or editing anything else in docs/.
---

# rag-system documentation

Start here. Every live doc is listed below with the question it answers. The repo's root
[`AGENTS.md`](../AGENTS.md) holds the ground rules, common commands and trip-wires. These docs link to it rather than
repeating it.

## How to read these docs

- **Code wins.** When a doc disagrees with the code, the code is right; fix the doc. Every live doc's front matter
  records `last_verified` and the commit it was checked against.
- **One fact, one home.** Each fact lives in exactly one doc, and other docs link to it. If you find the same fact in
  two places, one of them is stale.
- **`UNVERIFIED:`** marks claims about production state that couldn't be checked from the repo. Each one says what
  would settle it.
- **Evidence records are never edited.** A deployment's dated audits and decisions live in `compliance/` (kept out of
  git). Changes go into a new dated file or an appended `## Amendment` block. See
  [compliance/README.md](compliance/README.md).
- **People, gate numbers and acronyms** are defined in [GLOSSARY.md](GLOSSARY.md).

## Start here, by task

| If you need to…                                 | Read                                                                                                         |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| See every component and the known gaps at once  | [COMPONENTS-CHEAT-SHEET.md](COMPONENTS-CHEAT-SHEET.md)                                                       |
| Understand how the system works                 | [architecture/ARCHITECTURE.md](architecture/ARCHITECTURE.md), then [RETRIEVAL.md](architecture/RETRIEVAL.md) |
| Know why something was built the way it was     | [architecture/DECISIONS.md](architecture/DECISIONS.md)                                                       |
| Call the HTTP API or the MCP server             | [reference/API.md](reference/API.md), [reference/MCP.md](reference/MCP.md)                                   |
| Add or configure a connector                    | [reference/CONNECTORS.md](reference/CONNECTORS.md)                                                           |
| Run generation without sending data to a vendor | [operations/LOCAL-GENERATION.md](operations/LOCAL-GENERATION.md)                                             |
| Embed with Azure OpenAI                         | [operations/AZURE-OPENAI-EMBEDDINGS.md](operations/AZURE-OPENAI-EMBEDDINGS.md)                               |
| Deploy to Azure                                 | [operations/AZURE-DEPLOYMENT.md](operations/AZURE-DEPLOYMENT.md)                                             |
| Measure retrieval or answer quality             | [evaluation/EVALUATION.md](evaluation/EVALUATION.md)                                                         |

## All live docs

### Top level

| Doc                                                    | Answers                                                                                    |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| [GLOSSARY.md](GLOSSARY.md)                             | Who the people named in these docs are; what gate numbers, data classes and acronyms mean. |
| [COMPONENTS-CHEAT-SHEET.md](COMPONENTS-CHEAT-SHEET.md) | Every component and provider on one page, what is on by default, and the gap map.          |

### Architecture

| Doc                                                                   | Answers                                                                                                                     |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| [ARCHITECTURE.md](architecture/ARCHITECTURE.md)                       | Packages, surfaces, ingestion pipeline, queue, schema, migrations, auth, startup gates, failure modes.                      |
| [RETRIEVAL.md](architecture/RETRIEVAL.md)                             | Hybrid search, the `/ask` pipeline stage by stage, chunking and embeddings.                                                 |
| [DECISIONS.md](architecture/DECISIONS.md)                             | The durable design decisions, why they were made, and what was rejected.                                                    |
| [SharePoint ACL spike](architecture/spikes/2026-12-sharepoint-acl.md) | Q1–Q5 for per-document SharePoint ACLs: how to run the read-only probe, what answers each, what B4/B6 assume until it runs. |

### Reference

| Doc                                      | Answers                                                                                  |
| ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| [API.md](reference/API.md)               | Every HTTP route: auth, rate limits, request and response shapes, error codes.           |
| [MCP.md](reference/MCP.md)               | The six MCP tools, the `documents://` resource, transports and their auth, client setup. |
| [CONNECTORS.md](reference/CONNECTORS.md) | Each connector's credentials, config and behaviour, and how to add a new one.            |

### Operations

| Doc                                                                         | Answers                                                                                                             |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| [LOCAL-GENERATION.md](operations/LOCAL-GENERATION.md)                       | Running answer generation on a self-hosted, OpenAI-compatible model.                                                |
| [AZURE-OPENAI-EMBEDDINGS.md](operations/AZURE-OPENAI-EMBEDDINGS.md)         | Setting up Azure OpenAI embeddings: Azure resource, env, eval, corpus switch, strict approval record, errors.       |
| [AZURE-DEPLOYMENT.md](operations/AZURE-DEPLOYMENT.md)                       | Deploying to Azure: prerequisites, private access leases, first deploy, strict mode, rollback, rotation, cost.      |
| [AI-FACTORY-INFRA-ASSESSMENT.md](operations/AI-FACTORY-INFRA-ASSESSMENT.md) | Whether the current Azure Terraform fits the AI.Factory subscription, where it conflicts, and what closes each gap. |

### Evaluation

| Doc                                                                   | Answers                                                                          |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [EVALUATION.md](evaluation/EVALUATION.md)                             | How quality is measured, the eval commands and gates, and the current numbers.   |
| [EVAL-GOLD-SET-GUIDE.md](evaluation/EVAL-GOLD-SET-GUIDE.md)           | How to run the session that authors the hand-verified gold set.                  |
| [EVAL-CORPUS-GROUND-TRUTH.md](evaluation/EVAL-CORPUS-GROUND-TRUTH.md) | The corpus-grounded claims tier: what's built, what isn't, and the rules for it. |

### Compliance

| Doc                               | Answers                                                                                |
| --------------------------------- | -------------------------------------------------------------------------------------- |
| [README.md](compliance/README.md) | What this folder holds, the evidence-record rules, and the `strict` boot requirements. |

### Design specs

| Doc                                                                                       | Answers                                                                                                                         |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| [Generic object storage](superpowers/specs/2026-12-12-generic-object-storage-design.md)   | Provider-neutral storage, the Azure Blob provider, and original files over MCP (inline or signed link).                         |
| [Generic object storage plan](superpowers/plans/2026-12-13-generic-object-storage.md)     | The task-by-task implementation plan for the generic object storage design.                                                     |
| [AI Factory deployment](superpowers/specs/2026-12-24-ai-factory-deployment-design.md)     | Private deployment into the AI.Factory subscription and the in-network CI/CD that deploys it.                                   |
| [Azure deployment plan](superpowers/plans/2026-12-15-azure-deployment.md)                 | The task-by-task plan that deploys rag-system on Azure (Container Apps, Flexible Server, Azure OpenAI).                         |
| [Per-source generation prompts plan](superpowers/plans/2026-12-18-source-prompts.md)      | The task-by-task implementation plan for per-source (knowledge base) generation prompts.                                        |
| [Architecture gap closure plan](superpowers/plans/2026-12-23-architecture-gap-closure.md) | Per-document SharePoint ACLs, Azure Government, secretless Graph and Postgres, Agents SDK bot, in-VNet CI, filtered HNSW scans. |

### Coding-agent guides

Linked from the root [`AGENTS.md`](../AGENTS.md), which holds the rules for every task.

| Doc                                                           | Answers                                                                                            |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| [architecture.md](agents/architecture.md)                     | Pipeline, package ground rules, where each concern lives, adding a provider, highest-care changes. |
| [compliance-strict-mode.md](agents/compliance-strict-mode.md) | Every gate `COMPLIANCE_MODE=strict` enforces at startup.                                           |
| [operations.md](agents/operations.md)                         | Full command list, local-only docs, Docker image-build catalog leaks, Railway IaC variables.       |
| [quality-and-testing.md](agents/quality-and-testing.md)       | What the git hooks enforce, quality gates, test-first rules.                                       |

### Elsewhere

- [`tests/web-e2e/README.md`](../tests/web-e2e/README.md): running the browser end-to-end suite and its environment
  traps.

## Changing docs

1. **Put the fact in its one home and link to it from elsewhere.** If no live doc is the right home, add one, give it
   front matter (`title`, `status`, `last_verified`, `answers`), and add it to this index.
2. **Rewrite the wrong sentence; don't append a correction block to it.** Git keeps the history.
3. **Cite code by path and symbol, not line number.**
4. **Run `node scripts/check-docs.mjs`; CI runs it too.** It fails on:
   - a live doc missing from this index;
   - a broken relative link;
   - missing front matter;
   - a `docs/` path cited from code that doesn't exist;
   - a known-false claim.
