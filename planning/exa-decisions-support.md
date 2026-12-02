# Exa Decisions Support — Planning

## Status: Implemented (2026-12-02)

The purpose of this document is to record the design decisions behind the
extension's support for Exa Decisions — a `decisions` parameter on the Search API
that answers typed questions about the search results with probabilities — and
the SDK upgrade that made it possible.

This is important because several choices here look arbitrary from the code
alone (a separate tool, an object where the SDK documents a boolean, a cap on
subjects), and the reasoning is what keeps the next change from undoing them.

## Context

The extension ran `exa-js` 1.10.2, which predates Decisions — the SDK has no
`decisions` type, and the API surface around it has moved on since. Two things
had to happen together: the SDK had to reach the version that speaks Decisions,
and the extension had to expose the capability in a shape an agent can use.

The API reference for the feature is the [Exa Decisions
documentation](https://exa.ai/docs/search/decisions.md); this document records
our decisions, not the vendor's.

## Decision 1: Upgrade the SDK to exa-js 2.x

The 1.x SDK cannot express a decisions request, and the surrounding API has
changed under it. The upgrade brings:

- `decisions` on the search options, with typed answers on the response.
- The current category set (`company`, `publication`, `news`, `personal site`,
  `financial report`, `people`) — the 1.x list no longer matches the API.
- `objective`, the 2.x statement of what a search turn should achieve.
- Per-request `signal`, so an aborted tool call cancels the HTTP request.
- `warnings` on the response, including `DECISIONS_UNAVAILABLE`, which tells a
  decision failure apart from a question the results simply do not cover.

Code that changed with it:

| Area | Change |
|------|--------|
| `web_search` | Sends `contents: { highlights: false }` — the tool returns titles and URLs, and `fetch_page` is what reads a page. 2.x returns full text by default, which would bill content the tool never shows. |
| `web_search` | Dropped the `snippet` mapping: neither SDK version puts a `snippet` on a search result, so it always resolved to `undefined`. |
| `web_search` | Added `objective`, passed to the SDK and to the hosted MCP tool. |
| `fetch_page` | Same shape as before, now with `signal` on the request. |
| Type imports | `@mariozechner/pi-coding-agent` → `@earendil-works/pi-coding-agent`, and `@sinclair/typebox` → `typebox`, matching the names pi 1.7.0 aliases at runtime. |

## Decision 2: A separate `web_decide` tool

Decisions could have been a parameter on `web_search`. They are not, because the
two answer different questions: `web_search` returns documents, `web_decide`
returns judgments with a probability attached. Mixing them would leave the
caller guessing which shape a response holds, and the two differ on the key
requirement as well — Decisions need an API key, plain search does not.

The tool name follows the existing pair (`web_search`, `fetch_page`): `web_decide`.

## Decision 3: The question shape

The API takes a `choice` question's criteria as a record of option name to
"when this option applies", and a `score` question's criteria as an ordered
array of levels. The tool takes both as arrays, because an array is what a model
produces reliably:

- `choice` → `options: [{ option, when }]`, mapped to the API's record.
- `score` → `levels: [...]`, passed through in order.
- `noul` → optional `criteria: { true, false }`, mapped to the API's pair.

Question names key the answers, so they are validated against the API's pattern
(1 to 64 letters, digits, underscores, hyphens).

## Decision 4: Validate before the API does

The API rejects a request that breaks its limits with a 400 and a message about
the request body. A model can act on that, but it can act faster on a message
that names the offending question. `validateDecisionRequest` checks the
question count, name pattern and uniqueness, option and level counts, and the
character limits, and returns one line per problem.

The limits themselves live in the API, so they are not restated here; they are
encoded in that one function.

## Decision 5: Decisions require a key

The hosted MCP endpoint serves `web_search_exa` and `web_fetch_exa` only — it
cannot answer decisions. Without `EXA_API_KEY`, `web_decide` returns a message
saying so instead of running a search whose questions would go unanswered.

## Decision 6: Ask for the evidence

The answers are drawn from the highlights of the top results, so the request
asks for highlights and the response carries them back. The caller can check an
answer against the excerpt it came from, and a refusal is legible as "these
results do not say".

## Decision 7: Ask for no contents with an object, never a boolean

exa-js 2.x documents `contents: false` for a titles-and-URLs-only search, and
implements it by deleting the field before sending. The API itself rejects a
boolean there — it wants an object — so the instruction only works through the
2.x SDK. Under 1.x, `search()` sent its options straight through, and a
`contents: false` became a `400`:

```
Invalid request body | Validation error: Invalid input: expected object, received boolean at "contents"
```

That is what a pi session running the old module in memory produced after the
upgrade: `web_search` failed, `web_decide` worked (it sends an object), and
nothing said a dependency was stale — pi keeps a loaded module for the life of
the process, so `/reload` did not pick up the new version.

The tool therefore asks for no contents with `contents: { highlights: false }`:
an object every SDK version passes through untouched, the same metadata-only
result, and the same price as omitting the field.

## Decision 8: Structured output for programmatic callers

Each tool declares an `outputSchema` and sets `structuredContent` on every path,
including the failure paths. Pi keeps the rendered text for the model and hands
the structured value to programmatic callers — a codemode script receives the
answers with their probabilities, the evidence, and the cost, instead of a
string to parse.

Two things follow from pi's contract and shaped the implementation:

- `structuredContent` must be JSON-safe, so the payload carries `null` rather
  than an absent key, and the answers go through a JSON round trip. The schema
  says the same, so what a script is told matches what it gets.
- A failure that still carries data is returned with `isError: true` instead of
  thrown: the model sees an error, and a script still receives the payload with
  the error list in it.

The model-facing path is untouched — the tool's text is what the model reads, and
the structured value is never sent to it.

## Decision 9: One call for many subjects

Exa answers questions about one search, so qualifying twenty prospects with one
question set costs twenty searches and, before this, twenty tool calls — twenty
turns of the model reading twenty near-identical answers.

`web_decide` now takes `subjects`: an array of `{ id, query, decisionPrompt? }`.
The question set, the filters, and the search type are shared; each subject is
its own search, run concurrently, and answered separately. The result keeps one
shape for both modes — a list of runs — so a script has a single code path
whether the call named one subject or ten.

Two decisions inside that:

- **A subject's own `decisionPrompt` overrides the shared one.** The shared
  prompt cannot name every subject, and naming the subject is what keeps an
  answer about the right entity when two share a name.
- **One subject failing does not sink the batch.** Each run carries its own
  error, so a single bad query still leaves the other answers standing.

A batch is capped at ten subjects per call: past that, the cost of one call
gets surprising enough that the caller should ask for what it needs.

## Files changed

| File | Change |
|------|--------|
| `index.ts` | Added `web_decide`; adapted `web_search` and `fetch_page` to exa-js 2.x; added `objective`; dropped the dead `snippet` mapping; later: structured output on all three tools and batch mode on `web_decide` |
| `README.md` | Documented the third tool, its question shape and limits, the SDK 2.x behavior, structured output, and batch mode |
| `package.json` | `exa-js` 2.x; pi and typebox as dev dependencies for the typecheck; `typecheck` and `smoke` scripts |
| `tsconfig.json` | New — the extension was never typechecked against the SDK's types |
| `smoke-test.ts` | New — exercises each tool against the live API |
| `planning/exa-decisions-support.md` | This file |

## Not done

- **Jev directly.** The model behind Decisions (TypeSafe's Jev) has its own API.
  Exa's Decisions is the better entry point for a pi extension; a direct Jev
  call would add a second credential for the same capability.
- **Streaming.** The SDK can stream a search with its decisions, but the tool
  returns one result, so there is nothing to stream into.
- **`lite` search.** Exa's low-cost search type accepts a reduced set of
  parameters; the tool exposes the type, and the API decides what it honors.
