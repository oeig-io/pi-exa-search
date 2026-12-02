# pi-exa-search

Exa web search extension for the pi coding agent.

The purpose of this extension is to give a pi session the live web: search it,
read the pages it finds, and ask it questions whose answers carry a probability
rather than prose.

## TOC

- [Installation](#installation)
- [Configuration](#configuration)
- [Tools](#tools)
  - [web_search — search the web](#web_search--search-the-web)
  - [fetch_page — extract page contents](#fetch_page--extract-page-contents)
  - [web_decide — ask typed questions about search results](#web_decide--ask-typed-questions-about-search-results)
- [Structured output](#structured-output)
- [Usage](#usage)
- [How It Works](#how-it-works)
  - [Why the free path works](#why-the-free-path-works)
  - [Why fetch_page exists](#why-fetch_page-exists)
- [Development](#development)

## Installation

Install by pointing pi at a local copy of this repo. This works fully offline and
does not depend on git remaining reachable.

1. Get the code onto the machine (clone, copy, `rsync`, etc.) at any path you like,
   e.g. `~/code/oeig/pi-exa-search`.

2. Install dependencies. **This step is required** — `node_modules/` is gitignored,
   and pi does **not** auto-run `npm install` for local-path packages (only for
   npm/git sources):

   ```bash
   cd ~/code/oeig/pi-exa-search
   npm install
   ```

3. Register the local path as a pi package:

   ```bash
   pi install ~/code/oeig/pi-exa-search
   ```

   This adds the path to `~/.pi/agent/settings.json` under `packages` **without
   copying** — pi loads the extension directly from your working copy, so edits
   take effect on the next start (or `/reload`). Use `pi install -l <path>` to write
   to project settings (`.pi/settings.json`) instead of user settings.

To uninstall: `pi remove ~/code/oeig/pi-exa-search` (or edit `settings.json`).

> **Use only one install method.** Do **not** also symlink the repo into
> `~/.pi/agent/extensions/`. That directory is auto-discovered, so combining it
> with `pi install` registers the `web_search` tool twice and pi will error with
> a tool conflict. Pick `pi install` (recommended) **or** the symlink, never both.

## Configuration

An Exa API key is **optional** for `web_search` and `fetch_page`. If you have one,
set it in your shell environment for higher rate limits and proper quota/billing:

```bash
export EXA_API_KEY="your-exa-api-key"
```

Add this to your shell profile (`~/.bashrc`, `~/.zshrc`, etc.) to persist it across sessions.

If an `EXA_API_KEY` is **not** set, those two tools automatically fall back to Exa's
public hosted MCP endpoint (`https://mcp.exa.ai/mcp`), which accepts
unauthenticated requests. This is rate-limited but free and requires no signup —
the same mechanism opencode uses to provide "free" web search.

`web_decide` needs a key: the hosted MCP endpoint serves plain search and page
fetching only, so it cannot answer decisions. Without a key the tool says so
instead of returning a partial answer.

## Tools

The extension registers three tools with pi.

### `web_search` — search the web

Search the web for current information, facts, news, or to verify up-to-date details.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| query | string | Yes | - | The search query |
| numResults | number | No | 5 | Max results to return (max: 100) |
| type | string | No | "auto" | "auto", "lite", "deep", "keyword", "neural", or "hybrid" |
| objective | string | No | - | What the search turn should achieve: which documents rank first, which to exclude, what to pull from them |
| domains | string[] | No | - | Restrict to these domains. *Requires EXA_API_KEY; ignored on the free path.* |
| excludeDomains | string[] | No | - | Exclude these domains. *Requires EXA_API_KEY; ignored on the free path.* |
| startDate | string | No | - | ISO date (YYYY-MM-DD). Published on or after this. *Requires EXA_API_KEY; ignored on the free path.* |
| endDate | string | No | - | ISO date (YYYY-MM-DD). Published on or before this. *Requires EXA_API_KEY; ignored on the free path.* |
| category | string | No | - | Content category: "company", "publication", "news", "personal site", "financial report", "people". *Requires EXA_API_KEY; ignored on the free path.* |

When filter parameters are supplied on the free path, the request still runs and
`details.filtersIgnored` is set to `true` so the caller can see the filters were
silently dropped.

### `fetch_page` — extract page contents

Fetch the full text of one or more URLs through Exa's server-side extraction.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| urls | string[] | Yes | - | URLs to fetch. Batch multiple URLs into a single call. |
| maxCharacters | number | No | 5000 | Characters of text per URL. Lower for quick reads, higher for full articles. |
| highlights | object | No | - | `{ query: string }` — extract only the parts of each page relevant to this query. *Requires EXA_API_KEY; ignored on the free path.* |
| subpages | number | No | - | Max number of linked subpages to crawl per URL (e.g. 5 to pull a docs section). *Requires EXA_API_KEY; ignored on the free path.* |
| subpageTarget | string[] | No | - | Keywords to prioritize when selecting subpages (e.g. "docs", "about", "pricing"). *Requires EXA_API_KEY; ignored on the free path.* |

When advanced parameters are supplied on the free path, the request still runs
with the basic text extraction and `details.filtersIgnored` is set to `true`.

### `web_decide` — ask typed questions about search results

Ask structured questions about a search and get typed answers with probabilities
(Exa Decisions). Use it when the answer needs a judgment call — qualify a lead,
triage a claim, verify an application, score a fit — rather than a fact to look up.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| query | string | One of | - | The search query that gathers the evidence the questions are answered from |
| subjects | object[] | One of | - | Ask the same questions of several subjects: `{ id, query, decisionPrompt? }`, up to 10 |
| questions | object[] | Yes | - | 1 to 100 questions, each with a name, a type, and instructions |
| decisionPrompt | string | No | - | Guidance applied to every question — which subject the questions are about, which sources count as evidence |
| numResults | number | No | 5 | Results the answers are drawn from, per subject (max: 20) |
| type | string | No | "auto" | "auto", "lite", "deep", "keyword", "neural", or "hybrid" |
| domains, excludeDomains, startDate, endDate, category | | No | - | Same filters as `web_search` |

Give either `query` (one subject) or `subjects` (several), never both. A subject's
own `decisionPrompt` overrides the shared one — that is where to name the subject
when two of them share a name.

Each subject is its own search, so a batch of ten costs ten searches. The answer
reports the total.

Each question in `questions` carries:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| name | string | Yes | Key the answer is returned under: 1 to 64 letters, digits, underscores, hyphens |
| type | string | Yes | "noul", "choice", or "score" |
| instructions | string | Yes | The question, in plain language |
| options | object[] | For "choice" | 2 to 255 options, each `{ option, when }` — the label and when it applies |
| levels | string[] | For "score" | 2 to 10 level descriptions, lowest first |
| criteria | object | For "noul" | Optional `{ true, false }` — what makes the statement true and false |

The tool answers every question in one search and returns, per question:

- **noul** — the probability that the statement is true (0 to 1).
- **choice** — the most likely option, the probability of each option, and the model's confidence.
- **score** — the probability-weighted level (0 to the last level), the level descriptions, the probability of each level, and the model's confidence.
- **refusal** — the results do not cover the question. Treat it as unsettled, not as a no.

The top results come back with the answers as the evidence behind them, so a
caller can check the answer against the page it came from. A request that breaks
one of the Exa limits (100 questions, 255 options, 10 levels, 5000 characters
per question, 15000 in total) is rejected with a readable message before it
reaches the API.

Example question set:

```jsonc
{
  "query": "ACME Payments funding and enterprise sales hiring",
  "decisionPrompt": "Answer about ACME Payments, the company at https://acme.example.com.",
  "questions": [
    {
      "name": "funding_stage",
      "type": "choice",
      "instructions": "What funding stage is ACME Payments at?",
      "options": [
        { "option": "seed", "when": "Pre-seed or seed funding only" },
        { "option": "early", "when": "Series A or Series B" }
      ]
    },
    {
      "name": "expanding_sales",
      "type": "noul",
      "instructions": "Is ACME Payments expanding its enterprise sales team?"
    },
    {
      "name": "ai_focus",
      "type": "score",
      "instructions": "How central is AI to ACME Payments' product positioning?",
      "levels": ["Not mentioned", "Minor feature", "Major feature", "Core"]
    }
  ]
}
```

The same questions about several subjects in one call:

```jsonc
{
  "subjects": [
    { "id": "acme", "query": "ACME Payments (https://acme.example.com) company",
      "decisionPrompt": "Answer about ACME Payments, the company at https://acme.example.com." },
    { "id": "globex", "query": "Globex Corporation (https://globex.example.com) company",
      "decisionPrompt": "Answer about Globex Corporation, the company at https://globex.example.com." }
  ],
  "questions": [ /* the same question set for every subject */ ]
}
```

One subject failing does not sink the batch: that subject carries its error, the
others still answer.

Decisions cost nothing beyond the price of the search they ride on. See the
[Exa Decisions docs](https://exa.ai/docs/search/decisions.md).

## Structured output

Every tool declares an `outputSchema` and sets `structuredContent` on every path,
so a programmatic caller receives data instead of the rendered text:

- **The model** still receives the rendered text — nothing about the tool's
  behavior in a session changes.
- **A codemode script** receives the structured value: the answers with their
  probabilities, the evidence behind them, and the cost of the call.

`web_decide` returns:

```jsonc
{
  "via": "sdk",              // or "none" when the request never ran
  "count": 2,                // subjects answered
  "costDollars": 0.014,      // total across the subjects
  "errors": ["..."],         // present when the request was rejected
  "runs": [
    {
      "id": "acme",
      "query": "ACME Payments (https://acme.example.com) company",
      "answers": {
        "funding_stage": {
          "type": "choice",         // "noul" | "choice" | "score" | "refusal" | "unknown"
          "choice": "early",
          "probabilities": { "seed": 0.03, "early": 0.88 },
          "confidence": 0.88
        }
      },
      "results": [{ "title": "...", "url": "...", "highlight": "..." }],
      "costDollars": 0.007,
      "warnings": [{ "code": "...", "path": "...", "message": "..." }],
      "error": null
    }
  ]
}
```

A request that fails is returned with `isError: true` and the same shape, so a
script can read the error list instead of catching an exception.

## Usage

Once installed, start pi and all three tools are available automatically:

```bash
pi
```

Verify they loaded with `pi list` (the local path should appear under packages).

The model can then use these tools for queries like:
- "Search for the latest React release" → `web_search`
- "Is this company still operating, and how big is it?" → `web_decide`
- "Qualify these twenty companies against our ICP" → `web_decide` with `subjects`
- "Find documentation on Exa API" → `web_search`
- "Read the contents of <url>" → `fetch_page`
- "What's on the iDempiere REST API docs page?" → `fetch_page`

## How It Works

When the LLM calls one of the tools:

1. Reads `EXA_API_KEY` from environment.
2. **If a key is set** — calls the Exa API via the `exa-js` SDK (authenticated path).
3. **If no key is set** — POSTs a JSON-RPC `tools/call` to Exa's public hosted
   MCP endpoint `https://mcp.exa.ai/mcp` (free, unauthenticated path) and parses
   the SSE/JSON response.
   - `web_search` uses the `web_search_exa` MCP tool.
   - `fetch_page` uses the `web_fetch_exa` MCP tool.
4. Formats results as markdown and returns them to the LLM. The `details.via`
   field reports which path was used (`sdk` or `mcp-free`).

`web_search` asks the API for titles and URLs only (`contents: { highlights:
false }`); reading a page is what `fetch_page` is for. `web_decide` asks for
highlights, because the answers are drawn from the highlights of the top results
and those same excerpts are the evidence the caller needs to judge the answer.

> ⚠️ **Warning** - Changing dependencies needs a restart, not a reload. Pi loads
> an extension's dependencies into its own process, and Node keeps a loaded
> module for the life of that process, so `/reload` keeps running the old
> version. After changing `package.json`, run `npm install` and restart pi. The
> failure this causes is quiet; see "Ask for no contents with an object, never a
> boolean" in `planning/exa-decisions-support.md`.

### Why the free path works

Exa runs a public MCP server at `https://mcp.exa.ai/mcp` that serves the
`web_search_exa` and `web_fetch_exa` tools without requiring an API key (it is
rate-limited). When a key is available it can be passed as `?exaApiKey=...`.
This is exactly how [opencode](https://github.com/sst/opencode) obtains free
Exa search — see `packages/opencode/src/tool/mcp-websearch.ts` in that repo.

### Why `fetch_page` exists

`curl` fails on many modern sites — JavaScript-rendered SPAs, Cloudflare
blocklists, aggressive bot detection, redirect chains. Exa fetches pages from
its own infrastructure and returns clean markdown, so it works where curl
returns a JS shell or a 403. See `planning/exa-expanded-api-usage.md` for the
full design notes.

## Development

```bash
npm install
npm run typecheck     # tsc --noEmit against the exa-js and pi types
npm run smoke         # calls the live Exa API; needs EXA_API_KEY
```

`npm run smoke` runs `smoke-test.ts` under Node's type stripping (Node 22.18+)
and exercises the tools against the live API: `node smoke-test.ts web_decide`,
`batch`, `web_search`, `fetch_page`, or `validate` (the request validator).
