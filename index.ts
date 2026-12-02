import Exa from "exa-js";
import type { ContentsOptions, DecisionAnswer, Decisions, DecisionQuestion } from "exa-js";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// Exa hosts a public MCP server that accepts unauthenticated requests.
// When no EXA_API_KEY is provided we fall back to it (rate-limited but free).
// When a key is provided it is passed as a query param for proper quota/billing.
// This mirrors how opencode obtains "free" Exa search.
//
// Exa Decisions (the `decisions` parameter on /search) is not served by that
// MCP endpoint, so the decisions tool needs a key of its own.
const EXA_MCP_BASE = "https://mcp.exa.ai/mcp";

/** The content categories the Exa API accepts. */
type ExaCategory =
	| "company"
	| "publication"
	| "news"
	| "personal site"
	| "financial report"
	| "people";

/**
 * A search that returns titles and URLs only.
 *
 * The API reads a false flag on a contents option as "not this one", but the
 * SDK's types model only `true` or the option object, and the SDK's own
 * `contents: false` works only because exa-js 2.x strips the boolean before
 * sending it — the API rejects a boolean there. An object with a false flag is
 * the one shape every SDK version passes through untouched, at the same price.
 */
const NO_CONTENTS = { highlights: false } as unknown as ContentsOptions;

/** A JSON-safe value: what a tool result's `structuredContent` may carry. */
type JsonValue =
	| string
	| number
	| boolean
	| null
	| JsonValue[]
	| { [key: string]: JsonValue };

/**
 * Round-trip a value through JSON so it is safe to carry as structured
 * content: no `undefined`, no class instances, nothing the result contract
 * would reject.
 */
function toJson(value: unknown): JsonValue {
	return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

/** The answers of one subject, as JSON-safe values. */
function toJsonAnswers(answers: Record<string, DecisionAnswer>): Record<string, JsonValue> {
	const out: Record<string, JsonValue> = {};
	for (const [name, answer] of Object.entries(answers)) {
		out[name] = toJson(answer);
	}
	return out;
}

/** How many subjects one batch call may carry. Each subject is its own search. */
const MAX_SUBJECTS = 10;

/**
 * The structured shapes the tools hand to programmatic callers. A tool that
 * declares an `outputSchema` sets `structuredContent` on every path, so a
 * script receives data instead of the rendered text.
 */
const viaSchema = Type.Union(
	[Type.Literal("sdk"), Type.Literal("mcp-free"), Type.Literal("mcp-keyed")],
	{ description: "Which path answered the call." },
);

const resultSummarySchema = Type.Object({
	title: Type.String(),
	url: Type.String(),
});

const searchOutputSchema = Type.Object({
	query: Type.String(),
	via: viaSchema,
	count: Type.Number(),
	filtersIgnored: Type.Boolean(),
	results: Type.Array(resultSummarySchema),
});

const fetchPageOutputSchema = Type.Object({
	urls: Type.Array(Type.String()),
	via: viaSchema,
	count: Type.Number(),
	filtersIgnored: Type.Boolean(),
	results: Type.Array(resultSummarySchema),
});

const decisionAnswerSchema = Type.Union(
	[
		Type.Object({ type: Type.Literal("noul"), noul: Type.Number() }),
		Type.Object({
			type: Type.Literal("choice"),
			choice: Type.String(),
			probabilities: Type.Record(Type.String(), Type.Number()),
			confidence: Type.Number(),
		}),
		Type.Object({
			type: Type.Literal("score"),
			score: Type.Number(),
			legend: Type.Record(Type.String(), Type.String()),
			probabilities: Type.Record(Type.String(), Type.Number()),
			confidence: Type.Number(),
		}),
		Type.Object({ type: Type.Literal("refusal") }),
		Type.Object({
			type: Type.Literal("unknown"),
			raw: Type.Record(Type.String(), Type.Unknown()),
		}),
	],
	{
		description:
			"One answer: a probability, a pick with probabilities, a score, or a refusal.",
	},
);

const decisionRunSchema = Type.Object({
	id: Type.String(),
	query: Type.String(),
	answers: Type.Record(Type.String(), decisionAnswerSchema),
	results: Type.Array(
		Type.Object({
			title: Type.String(),
			url: Type.String(),
			highlight: Type.Union([Type.String(), Type.Null()]),
		}),
	),
	costDollars: Type.Union([Type.Number(), Type.Null()]),
	warnings: Type.Union(
		[
			Type.Array(
				Type.Object({ code: Type.String(), path: Type.String(), message: Type.String() }),
			),
			Type.Null(),
		],
	),
	error: Type.Union([Type.String(), Type.Null()]),
});

const decisionOutputSchema = Type.Object({
	via: Type.Union([Type.Literal("sdk"), Type.Literal("none")]),
	count: Type.Number(),
	costDollars: Type.Optional(Type.Number()),
	errors: Type.Optional(Type.Array(Type.String())),
	runs: Type.Array(decisionRunSchema),
});

interface SearchResultItem {
	title: string;
	url: string;
	snippet?: string;
}

interface ContentResultItem {
	title: string;
	url: string;
	text?: string;
	highlights?: string[];
	summary?: string;
}

/** A decision question as the tool accepts it. */
interface DecisionQuestionInput {
	name: string;
	type: "noul" | "choice" | "score";
	instructions: string;
	/** For `choice` questions: the options and when each one applies. */
	options?: { option: string; when: string }[];
	/** For `score` questions: the ordered levels, lowest first. */
	levels?: string[];
	/** For `noul` questions: what makes the statement true and what makes it false. */
	criteria?: { true?: string; false?: string };
}

/** One subject of a batch: what to search, and what to call it. */
interface SubjectInput {
	id: string;
	query: string;
	/** Guidance for this subject only; overrides the shared decisionPrompt. */
	decisionPrompt?: string;
}

/** The decision request as the tool accepts it. */
interface DecisionRequest {
	query?: string;
	subjects?: SubjectInput[];
	questions: DecisionQuestionInput[];
	decisionPrompt?: string;
}

/** The details a decision call reports back. */
interface DecisionDetails {
	via: "sdk" | "none";
	query?: string;
	count?: number;
	answers?: Record<string, DecisionAnswer>;
	results?: { title: string | null; url: string }[];
	costDollars?: number;
	warnings?: { code: string; path: string; message: string }[];
	error?: string;
	errors?: string[];
	subjects?: { id: string; query: string }[];
}

/** The `getContents` options the fetch_page tool builds. */
interface ContentsOptionsInput {
	text: { maxCharacters: number; includeHtmlTags?: boolean };
	highlights?: { query: string };
	subpages?: number;
	subpageTarget?: string[];
}

/**
 * Call the hosted Exa MCP endpoint (the free, no-key path).
 * Sends a JSON-RPC tools/call for `web_search_exa` and parses the
 * SSE / JSON response into a normalized result list.
 */
async function searchViaMcp(
	query: string,
	numResults: number,
	objective: string | undefined,
	apiKey: string | undefined,
	signal: AbortSignal | undefined,
): Promise<SearchResultItem[]> {
	const url = apiKey ? `${EXA_MCP_BASE}?exaApiKey=${encodeURIComponent(apiKey)}` : EXA_MCP_BASE;

	const response = await fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "web_search_exa",
				arguments: {
					query,
					type: "auto",
					numResults,
					livecrawl: "fallback",
					...(objective ? { objective } : {}),
				},
			},
		}),
		signal,
	});

	if (!response.ok) {
		throw new Error(`Exa MCP request failed: ${response.status} ${response.statusText}`);
	}

	const body = await response.text();
	const text = parseMcpResponse(body);
	if (!text) return [];

	return parseExaTextResults(text);
}

/**
 * Call the hosted Exa MCP endpoint to fetch the contents of one or more URLs.
 * Uses the `web_fetch_exa` tool (the public, no-key MCP tool for content extraction).
 */
async function fetchPageViaMcp(
	urls: string[],
	maxCharacters: number,
	apiKey: string | undefined,
	signal: AbortSignal | undefined,
): Promise<ContentResultItem[]> {
	const url = apiKey ? `${EXA_MCP_BASE}?exaApiKey=${encodeURIComponent(apiKey)}` : EXA_MCP_BASE;

	const response = await fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "web_fetch_exa",
				arguments: { urls, maxCharacters },
			},
		}),
		signal,
	});

	if (!response.ok) {
		throw new Error(`Exa MCP fetch failed: ${response.status} ${response.statusText}`);
	}

	const body = await response.text();
	const text = parseMcpResponse(body);
	if (!text) return [];

	return parseExaTextContents(text);
}

/**
 * Extract the inner tool text from an MCP response, which may arrive as
 * a direct JSON body or as Server-Sent Events (`data: {...}` lines).
 */
function parseMcpResponse(body: string): string | undefined {
	const tryPayload = (payload: string): string | undefined => {
		const trimmed = payload.trim();
		if (!trimmed.startsWith("{")) return undefined;
		try {
			const data = JSON.parse(trimmed);
			const content = data?.result?.content;
			if (Array.isArray(content)) {
				const item = content.find((c: { text?: string }) => c?.text);
				return item?.text;
			}
		} catch {
			// fall through
		}
		return undefined;
	};

	const direct = tryPayload(body);
	if (direct) return direct;

	for (const line of body.split("\n")) {
		if (!line.startsWith("data: ")) continue;
		const data = tryPayload(line.substring(6));
		if (data) return data;
	}
	return undefined;
}

/**
 * The Exa MCP web_search tool returns either a JSON string of results or a
 * human-readable "Title: / URL: / Highlights:" text block. Handle both.
 */
function parseExaTextResults(text: string): SearchResultItem[] {
	const trimmed = text.trim();

	// Try structured JSON first.
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			const parsed = JSON.parse(trimmed);
			const arr = Array.isArray(parsed) ? parsed : parsed.results;
			if (Array.isArray(arr)) {
				return arr
					.map((r: { title?: string; url?: string; text?: string; snippet?: string }) => ({
						title: r.title ?? r.url ?? "Untitled",
						url: r.url ?? "",
						snippet: r.snippet ?? r.text,
					}))
					.filter((r) => r.url);
			}
		} catch {
			// fall through to text parsing
		}
	}

	// Fall back to parsing the readable text block(s).
	const results: SearchResultItem[] = [];
	const blocks = trimmed.split(/\n(?=Title:)/);
	for (const block of blocks) {
		const titleMatch = block.match(/Title:\s*(.*)/);
		const urlMatch = block.match(/URL:\s*(\S+)/);
		if (!urlMatch) continue;
		const highlightsIdx = block.search(/Highlights?:/i);
		let snippet: string | undefined;
		if (highlightsIdx !== -1) {
			snippet = block
				.slice(highlightsIdx)
				.replace(/Highlights?:/i, "")
				.trim()
				.split("\n")
				.slice(0, 3)
				.join(" ")
				.slice(0, 500);
		}
		results.push({
			title: titleMatch?.[1]?.trim() || urlMatch[1],
			url: urlMatch[1],
			snippet,
		});
	}
	return results;
}

/**
 * Parse the response of the Exa MCP `web_fetch_exa` tool. It returns either a
 * JSON array of {title, url, text} records or a human-readable text block of
 * "Title: ... / URL: ... / Content: ..." sections, one per URL.
 */
function parseExaTextContents(text: string): ContentResultItem[] {
	const trimmed = text.trim();

	// Try structured JSON first.
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			const parsed = JSON.parse(trimmed);
			const arr = Array.isArray(parsed) ? parsed : parsed.results;
			if (Array.isArray(arr)) {
				return arr
					.map((r: { title?: string; url?: string; text?: string }) => ({
						title: r.title ?? r.url ?? "Untitled",
						url: r.url ?? "",
						text: r.text,
					}))
					.filter((r) => r.url);
			}
		} catch {
			// fall through
		}
	}

	// Fall back to parsing the readable text block(s). MediaWiki-style responses
	// emit a "title / URL: / page chrome" header followed by a blank line and the
	// actual content (which may itself start with a `# Heading` and contains no
	// repeated URL). Older responses (and the web_search tool) emit one
	// `Title: / URL: / Content:` block per result.
	//
	// Split into sections on a blank line that precedes a new heading-like line,
	// then walk the sections: each section inherits the most recently seen URL
	// and adds its body. The page title is the first `# ...` heading or the
	// explicit `Title:` line in the first section that carries the URL.
	const results: ContentResultItem[] = [];
	const sections = trimmed.split(/\n\s*\n(?=(?:Title:|#\s))/);
	let currentUrl: string | undefined;
	let currentTitle: string | undefined;
	let bodyParts: string[] = [];
	const flush = () => {
		if (!currentUrl) return;
		const body = bodyParts
			.join("\n\n")
			.split("\n")
			.filter((l) => !/^\s*(Author|Published):/i.test(l))
			.join("\n")
			.replace(/^\s*(Content|Text|Highlights?):\s*/i, "")
			.trim();
		results.push({
			title: currentTitle || currentUrl,
			url: currentUrl,
			text: body || undefined,
		});
		bodyParts = [];
	};
	for (const section of sections) {
		const urlMatch = section.match(/URL:\s*(\S+)/);
		if (urlMatch) {
			// A new URL starts a new result. Flush whatever we had.
			flush();
			currentUrl = urlMatch[1];
			currentTitle =
				section.match(/^Title:\s*(.+)/m)?.[1]?.trim()
				|| section.match(/^#\s+(.+)/m)?.[1]?.trim()
				|| section.split("\n", 1)[0]?.trim();
		}
		// Body: everything after the URL line (if any), else the whole section.
		const startFrom = urlMatch
			? section.indexOf(urlMatch[0]) + urlMatch[0].length
			: 0;
		const chunk = section.slice(startFrom).trim();
		if (chunk) bodyParts.push(chunk);
	}
	flush();
	return results;
}

/**
 * Map the tool's question shape onto the Exa `decisions` payload.
 * A `choice` question carries its options as a record of option name to
 * "when this option applies"; a `score` question carries its levels as an
 * ordered array; a `noul` question may carry true/false criteria.
 */
function buildDecisions(
	questions: DecisionQuestionInput[],
	decisionPrompt?: string,
): Decisions {
	const mapped: Record<string, DecisionQuestion> = {};

	for (const question of questions) {
		if (question.type === "choice") {
			const criteria: Record<string, string> = {};
			for (const option of question.options ?? []) {
				criteria[option.option] = option.when;
			}
			mapped[question.name] = {
				type: "choice",
				instructions: question.instructions,
				criteria,
			};
		} else if (question.type === "score") {
			mapped[question.name] = {
				type: "score",
				instructions: question.instructions,
				criteria: question.levels ?? [],
			};
		} else {
			const isTrue = question.criteria?.true;
			const isFalse = question.criteria?.false;
			mapped[question.name] =
				isTrue && isFalse
					? {
							type: "noul",
							instructions: question.instructions,
							criteria: { true: isTrue, false: isFalse },
						}
					: { type: "noul", instructions: question.instructions };
		}
	}

	return decisionPrompt
		? { decisionPrompt, questions: mapped }
		: { questions: mapped };
}

/**
 * Check a decision request against the limits the Exa API enforces, so a
 * malformed request fails with a readable message instead of a 400.
 */
function validateDecisionRequest(request: DecisionRequest): string[] {
	const errors: string[] = [];
	const questions = request.questions;
	const decisionPrompt = request.decisionPrompt;

	const hasQuery = Boolean(request.query?.trim());
	const hasSubjects = Boolean(request.subjects?.length);

	if (hasQuery && hasSubjects) {
		errors.push("give either query or subjects, not both");
	}
	if (!hasQuery && !hasSubjects) {
		errors.push("give query for one subject, or subjects for several");
	}

	if (hasSubjects) {
		const subjects = request.subjects ?? [];
		if (subjects.length > MAX_SUBJECTS) {
			errors.push(
				`subjects holds at most ${MAX_SUBJECTS} entries (got ${subjects.length})`,
			);
		}
		const ids = new Set<string>();
		for (const subject of subjects) {
			if (!subject.id?.trim()) {
				errors.push("every subject needs an id");
			} else if (subject.id.length > 64) {
				errors.push(`subject id "${subject.id}" is longer than 64 characters`);
			}
			if (ids.has(subject.id)) {
				errors.push(`subject id "${subject.id}" is used twice`);
			}
			ids.add(subject.id);
			if (!subject.query?.trim()) {
				errors.push(`subject "${subject.id}" needs a query`);
			}
			if (subject.decisionPrompt && subject.decisionPrompt.length > 5000) {
				errors.push(
					`the decisionPrompt for subject "${subject.id}" is longer than 5000 characters`,
				);
			}
		}
	}

	if (questions.length < 1 || questions.length > 100) {
		errors.push(`questions must hold 1 to 100 entries (got ${questions.length})`);
	}

	const names = new Set<string>();
	let questionText = 0;

	for (const question of questions) {
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(question.name)) {
			errors.push(
				`question name "${question.name}" must be 1 to 64 letters, digits, underscores or hyphens`,
			);
		}
		if (names.has(question.name)) {
			errors.push(`question name "${question.name}" is used twice`);
		}
		names.add(question.name);

		if (!question.instructions?.trim()) {
			errors.push(`question "${question.name}" needs instructions`);
		}

		if (question.type === "choice") {
			const options = question.options ?? [];
			if (options.length < 2 || options.length > 255) {
				errors.push(
					`choice question "${question.name}" needs 2 to 255 options (got ${options.length})`,
				);
			}
			const optionNames = new Set<string>();
			for (const option of options) {
				if (!option.option?.trim()) {
					errors.push(`choice question "${question.name}" has an option with no name`);
				}
				if (optionNames.has(option.option)) {
					errors.push(
						`choice question "${question.name}" repeats the option "${option.option}"`,
					);
				}
				optionNames.add(option.option);
				if (!option.when?.trim()) {
					errors.push(
						`choice question "${question.name}" option "${option.option}" needs a description of when it applies`,
					);
				}
			}
			questionText += question.instructions?.length ?? 0;
			questionText += options.reduce(
				(total, option) => total + (option.option?.length ?? 0) + (option.when?.length ?? 0),
				0,
			);
		} else if (question.type === "score") {
			const levels = question.levels ?? [];
			if (levels.length < 2 || levels.length > 10) {
				errors.push(
					`score question "${question.name}" needs 2 to 10 levels, lowest first (got ${levels.length})`,
				);
			}
			for (const level of levels) {
				if (!level?.trim()) {
					errors.push(`score question "${question.name}" has an empty level`);
				}
			}
			questionText += question.instructions?.length ?? 0;
			questionText += levels.reduce((total, level) => total + (level?.length ?? 0), 0);
		} else {
			const isTrue = question.criteria?.true;
			const isFalse = question.criteria?.false;
			if ((isTrue && !isFalse) || (!isTrue && isFalse)) {
				errors.push(
					`noul question "${question.name}" needs both criteria.true and criteria.false, or neither`,
				);
			}
			questionText += question.instructions?.length ?? 0;
			questionText += (isTrue?.length ?? 0) + (isFalse?.length ?? 0);
		}

		questionText += question.name.length;
	}

	if (decisionPrompt && decisionPrompt.length > 5000) {
		errors.push(`decisionPrompt is limited to 5000 characters (got ${decisionPrompt.length})`);
	}
	if (questionText > 15000) {
		errors.push(
			`the questions together are limited to 15000 characters (got ${questionText})`,
		);
	}

	return errors;
}

/**
 * Render one decision answer. The probability is the point of the answer, so
 * it is shown next to the answer itself, with the full spread underneath.
 */
function formatDecisionAnswer(name: string, answer: DecisionAnswer): string {
	switch (answer.type) {
		case "noul":
			return `${name}: ${answer.noul} (probability the statement is true)`;
		case "choice": {
			const top = answer.probabilities[answer.choice] ?? 0;
			const spread = Object.entries(answer.probabilities)
				.map(([option, probability]) => `${option} ${probability}`)
				.join(" | ");
			return `${name}: ${answer.choice} (probability ${top}, confidence ${answer.confidence})\n   ${spread}`;
		}
		case "score": {
			const levels = Object.entries(answer.probabilities)
				.map(([level, probability]) => `${level} "${answer.legend[level] ?? ""}" ${probability}`)
				.join(" | ");
			const highest = Object.keys(answer.probabilities).length - 1;
			return `${name}: ${answer.score} of ${highest} (confidence ${answer.confidence})\n   ${levels}`;
		}
		case "refusal":
			return `${name}: refused - the search results do not cover this question`;
		default:
			return `${name}: ${JSON.stringify((answer as { raw: unknown }).raw)}`;
	}
}

/** One subject's answers, the evidence behind them, and the outcome. */
interface DecisionRun {
	id: string;
	query: string;
	answers: Record<string, DecisionAnswer>;
	results: { title: string; url: string; highlight?: string }[];
	costDollars?: number;
	warnings?: { code: string; path: string; message: string }[];
	error?: string;
}

/**
 * Render one subject's outcome. A single subject shows the excerpts its
 * answers were drawn from; a batch keeps to titles and URLs so a long batch
 * stays readable.
 */
function renderDecisionRun(run: DecisionRun, excerpts: boolean): string {
	const sections: string[] = [];

	const answerLines = Object.entries(run.answers).map(([name, answer]) =>
		formatDecisionAnswer(name, answer),
	);
	sections.push(answerLines.length > 0 ? answerLines.join("\n") : "No answers were returned.");

	if (run.error) {
		sections.push(`Failed: ${run.error}`);
	}

	const evidence = run.results.map(
		(r, i) =>
			`${i + 1}. [${r.title}](${r.url})${excerpts && r.highlight ? `\n   ${r.highlight.slice(0, 300)}` : ""}`,
	);
	sections.push(
		evidence.length > 0
			? `Evidence (${evidence.length} result${evidence.length === 1 ? "" : "s"}):\n${evidence.join("\n")}`
			: "No evidence was returned.",
	);

	if (run.warnings && run.warnings.length > 0) {
		sections.push(
			`Warnings:\n${run.warnings.map((w) => `- ${w.code} ${w.path}: ${w.message}`).join("\n")}`,
		);
	}

	return sections.join("\n\n");
}

/** The search types the tools expose. */
const searchTypeSchema = Type.Union(
	[
		Type.Literal("auto"),
		Type.Literal("lite"),
		Type.Literal("deep"),
		Type.Literal("keyword"),
		Type.Literal("neural"),
		Type.Literal("hybrid"),
	],
	{
		description:
			"Search type: 'auto' (default), 'lite' (low cost), 'deep' (iterative research), 'keyword' (exact match), 'neural' (semantic), or 'hybrid'.",
	},
);

/** The filters both search tools accept. */
const searchFilterProperties = {
	domains: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Restrict results to these domains (e.g. ['nytimes.com', 'reuters.com']). Requires EXA_API_KEY; ignored on the free path.",
		}),
	),
	excludeDomains: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Exclude results from these domains. Requires EXA_API_KEY; ignored on the free path.",
		}),
	),
	startDate: Type.Optional(
		Type.String({
			description:
				"ISO date (YYYY-MM-DD). Only return results published on or after this date. Requires EXA_API_KEY; ignored on the free path.",
		}),
	),
	endDate: Type.Optional(
		Type.String({
			description:
				"ISO date (YYYY-MM-DD). Only return results published on or before this date. Requires EXA_API_KEY; ignored on the free path.",
		}),
	),
	category: Type.Optional(
		Type.String({
			description:
				"Exa content category to focus on ('company', 'publication', 'news', 'personal site', 'financial report', 'people'). Requires EXA_API_KEY; ignored on the free path.",
		}),
	),
};

const searchTool = defineTool({
	name: "web_search",
	label: "Web Search",
	description:
		"Search the web for current information, facts, news, or to verify up-to-date details. Use this when you need information that may have changed recently or isn't in your training data.",
	promptSnippet: "Search the web",
	promptGuidelines: [
		"Use web_search for factual queries, recent events, or verifying current information.",
		"Synthesize web_search results into a coherent answer rather than just listing links.",
		"Use web_search domains / excludeDomains to focus on authoritative or relevant sources (requires EXA_API_KEY; ignored on the free path).",
		"Use web_search startDate / endDate for news and research queries to avoid stale results (requires EXA_API_KEY; ignored on the free path).",
		"Use web_search category (e.g. 'news', 'company', 'publication') to bias results toward a specific content type (requires EXA_API_KEY; ignored on the free path).",
		"After web_search surfaces a promising URL, call fetch_page to read its full content rather than running curl in the bash tool.",
		"Use web_decide instead of web_search when the question needs a judgment call rather than a fact to look up.",
	],
	parameters: Type.Object({
		query: Type.String({ description: "The search query" }),
		numResults: Type.Optional(
			Type.Number({ description: "Maximum number of results to return (default: 5, max: 100)" }),
		),
		type: Type.Optional(searchTypeSchema),
		objective: Type.Optional(
			Type.String({
				description:
					"What this search turn should achieve: which documents should rank first, which to exclude, and what to pull from them. Requires EXA_API_KEY; ignored on the free path.",
			}),
		),
		...searchFilterProperties,
	}),
	outputSchema: searchOutputSchema,
	async execute(toolCallId, params, signal) {
		const apiKey = process.env.EXA_API_KEY;
		const numResults = params.numResults ?? 5;

		let results: SearchResultItem[];
		let via: "sdk" | "mcp-free" | "mcp-keyed";
		// Surface filter usage so users can tell when a no-key run silently dropped
		// filters because the MCP path doesn't support them.
		const filterParamsUsed =
			(params.domains && params.domains.length > 0) ||
			(params.excludeDomains && params.excludeDomains.length > 0) ||
			params.startDate !== undefined ||
			params.endDate !== undefined ||
			params.category !== undefined;
		const filtersIgnored = !apiKey && filterParamsUsed;

		if (apiKey) {
			// Authenticated path via the official SDK. NO_CONTENTS keeps the
			// request to titles and URLs; fetch_page reads the pages themselves.
			const exa = new Exa(apiKey);
			const common = {
				numResults,
				includeDomains: params.domains,
				excludeDomains: params.excludeDomains,
				startPublishedDate: params.startDate,
				endPublishedDate: params.endDate,
				category: params.category as ExaCategory | undefined,
				objective: params.objective,
			};
			const result =
				params.type === "deep"
					? await exa.search(
							params.query,
							{ ...common, type: "deep", contents: NO_CONTENTS },
							{ signal },
						)
					: await exa.search(
							params.query,
							{ ...common, type: params.type ?? "auto", contents: NO_CONTENTS },
							{ signal },
						);
			results = (result.results ?? []).map((r) => ({
				title: r.title ?? r.url,
				url: r.url,
			}));
			via = "sdk";
		} else {
			// Free path: Exa's public hosted MCP endpoint, no API key required.
			// Filter parameters are not supported by the hosted MCP tool.
			results = await searchViaMcp(
				params.query,
				numResults,
				params.objective,
				undefined,
				signal,
			);
			via = "mcp-free";
		}

		if (!results || results.length === 0) {
			return {
				content: [{ type: "text", text: "No results found for the query." }],
				details: {
					query: params.query,
					count: 0,
					via,
					filtersIgnored: filtersIgnored || undefined,
					results: [],
				},
				structuredContent: {
					query: params.query,
					via,
					count: 0,
					filtersIgnored: Boolean(filtersIgnored),
					results: [],
				},
			};
		}

		// Format results as markdown for the LLM to read
		const formattedResults = results
			.map((r, i) => {
				const snippet = r.snippet ? `\n${r.snippet}` : "";
				return `${i + 1}. [${r.title}](${r.url})${snippet}`;
			})
			.join("\n\n");

		const summary = `Found ${results.length} results for "${params.query}":\n\n${formattedResults}`;

		return {
			content: [{ type: "text", text: summary }],
			details: {
				query: params.query,
				count: results.length,
				via,
				filtersIgnored: filtersIgnored || undefined,
				results: results.map((r) => ({ title: r.title, url: r.url })),
			},
			structuredContent: {
				query: params.query,
				via,
				count: results.length,
				filtersIgnored: Boolean(filtersIgnored),
				results: results.map((r) => ({ title: r.title, url: r.url })),
			},
		};
	},
});

const fetchPageTool = defineTool({
	name: "fetch_page",
	label: "Fetch Page",
	description:
		"Fetch the full text of one or more URLs through Exa's server-side extraction. " +
		"Use this when a site blocks curl, requires JavaScript to render, or you need clean " +
		"markdown instead of raw HTML. Prefer this over running curl in the bash tool. " +
		"Batch multiple URLs in a single call when possible.",
	promptSnippet: "Fetch page contents",
	promptGuidelines: [
		"Use fetch_page to read the content of a specific URL rather than running curl in the bash tool — it handles JS-rendered pages, bot-detection, and PDF extraction server-side.",
		"Batch multiple URLs into a single fetch_page call when you need content from several pages.",
		"Set fetch_page maxCharacters lower (e.g. 2000) for quick reads, higher (10000+) for full article extraction.",
		"Pass a fetch_page highlights query to extract only the parts of a page relevant to a specific question (EXA_API_KEY only).",
	],
	parameters: Type.Object({
		urls: Type.Array(Type.String(), {
			description: "List of URLs to fetch. Batch multiple URLs into a single call when possible.",
		}),
		maxCharacters: Type.Optional(
			Type.Number({
				description:
					"Maximum characters of text to return per URL (default: 5000). Lower this for quick reads; raise it for full article extraction.",
			}),
		),
		highlights: Type.Optional(
			Type.Object(
				{
					query: Type.String({
						description:
							"Extract only the parts of each page most relevant to this query. Requires EXA_API_KEY; ignored on the free path.",
					}),
				},
				{
					description:
						"Query-focused extraction. When set, returns only excerpts relevant to the query instead of the full page text. Requires EXA_API_KEY; ignored on the free path.",
				},
			),
		),
		subpages: Type.Optional(
			Type.Number({
				description:
					"Maximum number of linked subpages to crawl from each URL (e.g. 5 to pull a docs section). Requires EXA_API_KEY; ignored on the free path.",
			}),
		),
		subpageTarget: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Keywords to prioritize when selecting subpages (e.g. ['docs', 'about', 'pricing']). Requires EXA_API_KEY; ignored on the free path.",
			}),
		),
	}),
	outputSchema: fetchPageOutputSchema,
	async execute(toolCallId, params, signal) {
		const apiKey = process.env.EXA_API_KEY;
		const maxCharacters = params.maxCharacters ?? 5000;
		const filterParamsUsed =
			(params.highlights !== undefined && params.highlights.query.length > 0) ||
			params.subpages !== undefined ||
			(params.subpageTarget && params.subpageTarget.length > 0);
		const filtersIgnored = !apiKey && filterParamsUsed;

		let results: ContentResultItem[];
		let via: "sdk" | "mcp-free" | "mcp-keyed";

		if (apiKey) {
			const exa = new Exa(apiKey);
			const textOptions: { maxCharacters: number; includeHtmlTags?: boolean } = {
				maxCharacters,
			};
			const sdkOptions: ContentsOptionsInput = { text: textOptions };

			if (params.highlights?.query) {
				sdkOptions.highlights = { query: params.highlights.query };
			}
			if (params.subpages !== undefined) {
				sdkOptions.subpages = params.subpages;
			}
			if (params.subpageTarget && params.subpageTarget.length > 0) {
				sdkOptions.subpageTarget = params.subpageTarget;
			}

			const response = await exa.getContents(params.urls, sdkOptions, { signal });
			// The SearchResult<T> conditional type from the SDK does not surface
			// the contents-derived fields (highlights, summary) when the options
			// object includes `| undefined`; the data is present at runtime, so
			// access them via a narrow cast. This matches the pattern used for
			// `snippet` in web_search above.
			results = (response.results ?? []).map((r) => ({
				title: r.title ?? r.url ?? "Untitled",
				url: r.url ?? "",
				text: r.text,
				highlights: (r as { highlights?: string[] }).highlights,
				summary: (r as { summary?: string }).summary,
			}));
			via = "sdk";
		} else {
			// Free path: hosted MCP web_fetch_exa tool. The free tool only
			// supports basic text extraction with a character cap — the more
			// advanced modes (highlights, subpages) require an API key.
			results = await fetchPageViaMcp(params.urls, maxCharacters, undefined, signal);
			via = "mcp-free";
		}

		if (!results || results.length === 0) {
			return {
				content: [{ type: "text", text: "No content extracted from the given URL(s)." }],
				details: {
					urls: params.urls,
					count: 0,
					via,
					filtersIgnored: filtersIgnored || undefined,
					results: [],
				},
				structuredContent: {
					urls: params.urls,
					via,
					count: 0,
					filtersIgnored: Boolean(filtersIgnored),
					results: [],
				},
			};
		}

		// Format results as markdown, one section per URL.
		const sections = results.map((r) => {
			const header = `## ${r.title}\n${r.url}`;
			const body = r.text ? `\n\n${r.text}` : "";
			const highlights = r.highlights && r.highlights.length > 0
				? `\n\n### Highlights\n${r.highlights.map((h) => `- ${h}`).join("\n")}`
				: "";
			const summary = r.summary ? `\n\n### Summary\n${r.summary}` : "";
			return `${header}${body}${highlights}${summary}`;
		});
		const summary = `Fetched ${results.length} page(s):\n\n${sections.join("\n\n---\n\n")}`;

		return {
			content: [{ type: "text", text: summary }],
			details: {
				urls: params.urls,
				count: results.length,
				via,
				filtersIgnored: filtersIgnored || undefined,
				results: results.map((r) => ({ title: r.title, url: r.url })),
			},
			structuredContent: {
				urls: params.urls,
				via,
				count: results.length,
				filtersIgnored: Boolean(filtersIgnored),
				results: results.map((r) => ({ title: r.title, url: r.url })),
			},
		};
	},
});

const decisionQuestionSchema = Type.Object({
	name: Type.String({
		description:
			"Identifier for the question, echoed back with its answer (letters, digits, underscores, hyphens; up to 64 characters).",
	}),
	type: Type.Union(
		[Type.Literal("noul"), Type.Literal("choice"), Type.Literal("score")],
		{
			description:
				"'noul' for a yes/no statement, 'choice' for a pick among named options, 'score' for a rating on ordered levels.",
		},
	),
	instructions: Type.String({ description: "The question, in plain language." }),
	options: Type.Optional(
		Type.Array(
			Type.Object({
				option: Type.String({ description: "The option label, as it appears in the answer." }),
				when: Type.String({ description: "When this option applies." }),
			}),
			{ description: "For a 'choice' question: 2 to 255 options." },
		),
	),
	levels: Type.Optional(
		Type.Array(Type.String(), {
			description: "For a 'score' question: 2 to 10 level descriptions, lowest first.",
		}),
	),
	criteria: Type.Optional(
		Type.Object(
			{
				true: Type.Optional(Type.String({ description: "When the statement is true." })),
				false: Type.Optional(Type.String({ description: "When the statement is false." })),
			},
			{ description: "For a 'noul' question: what makes the statement true and false. Optional." },
		),
	),
});

const decideTool = defineTool({
	name: "web_decide",
	label: "Web Decide",
	description:
		"Ask structured questions about a web search and get typed answers with probabilities (Exa Decisions). " +
		"Use this when the answer needs a judgment call — qualify a lead, triage a claim, verify an application, score a fit — " +
		"rather than a fact to look up. Each answer carries a probability, so a threshold can separate a decision from a case for review. " +
		"Pass subjects to ask the same questions of several subjects in one call; each subject is its own search, so each is billed separately. " +
		"Requires EXA_API_KEY.",
	promptSnippet: "Ask typed questions about search results and get answers with probabilities",
	promptGuidelines: [
		"Use web_decide when the answer needs a judgment (qualify, triage, verify, score) — web_search returns documents, web_decide returns probabilities.",
		"Use web_decide with one call carrying up to 100 named questions, so the same questions are asked of every subject.",
		"Use web_decide with a subjects array to ask the same questions of many subjects at once — one call, one answer set per subject.",
		"Read web_decide probabilities as evidence strength: a spread-out answer or a refusal means the results do not cover the question.",
		"Use fetch_page to read a page that web_decide surfaced when the full text is needed.",
	],
	parameters: Type.Object({
		query: Type.Optional(
			Type.String({
				description:
					"The search query that gathers the evidence the questions are answered from. Use this for one subject, or pass subjects to ask about several.",
			}),
		),
		subjects: Type.Optional(
			Type.Array(
				Type.Object({
					id: Type.String({
						description:
							"Label for this subject. The answers are keyed by it, so keep it short and unique.",
					}),
					query: Type.String({ description: "The search query for this subject." }),
					decisionPrompt: Type.Optional(
						Type.String({
							description:
								"Guidance for this subject only. It overrides the shared decisionPrompt, and is where to name the subject when two share a name.",
						}),
					),
				}),
				{
					description:
						"Ask the same questions of several subjects in one call. Each subject is its own search, so each is billed as its own search.",
				},
			),
		),
		questions: Type.Array(decisionQuestionSchema, {
			description:
				"The questions to answer about the search results: 1 to 100, each with a name, a type, and instructions.",
		}),
		decisionPrompt: Type.Optional(
			Type.String({
				description:
					"Guidance applied to every question — which subject the questions are about, which sources count as evidence. In a batch, name the subject in its own decisionPrompt when two subjects share a name.",
			}),
		),
		numResults: Type.Optional(
			Type.Number({
				description:
					"Number of results the answers are drawn from, per subject (default: 5, max: 20). More results mean more evidence.",
			}),
		),
		type: Type.Optional(searchTypeSchema),
		...searchFilterProperties,
	}),
	outputSchema: decisionOutputSchema,
	async execute(toolCallId, params, signal) {
		const apiKey = process.env.EXA_API_KEY;
		if (!apiKey) {
			const details: DecisionDetails = { via: "none", error: "missing EXA_API_KEY" };
			return {
				content: [
					{
						type: "text",
						text: "Exa Decisions needs an EXA_API_KEY. The free hosted MCP endpoint cannot answer decisions.",
					},
				],
				details,
				structuredContent: {
					via: "none",
					count: 0,
					errors: ["missing EXA_API_KEY"],
					runs: [],
				},
				isError: true,
			};
		}

		const errors = validateDecisionRequest(params);
		if (errors.length > 0) {
			const details: DecisionDetails = { via: "none", errors };
			return {
				content: [
					{
						type: "text",
						text: `Fix the decision request:\n${errors.map((error) => `- ${error}`).join("\n")}`,
					},
				],
				details,
				structuredContent: { via: "none", count: 0, errors, runs: [] },
				isError: true,
			};
		}

		// One subject or many: every subject is one search, answered with the
		// same questions.
		const subjects: SubjectInput[] = params.subjects?.length
			? params.subjects
			: [{ id: params.query as string, query: params.query as string }];

		const exa = new Exa(apiKey);
		const numResults = Math.min(params.numResults ?? 5, 20);

		// The answers come from the highlights of the top results, so the request
		// asks for highlights and the response carries them back as evidence.
		const runs: DecisionRun[] = await Promise.all(
			subjects.map(async (subject): Promise<DecisionRun> => {
				const decisionPrompt = subject.decisionPrompt ?? params.decisionPrompt;
				const common = {
					numResults,
					includeDomains: params.domains,
					excludeDomains: params.excludeDomains,
					startPublishedDate: params.startDate,
					endPublishedDate: params.endDate,
					category: params.category as ExaCategory | undefined,
					decisions: buildDecisions(params.questions, decisionPrompt),
				};
				try {
					const result =
						params.type === "deep"
							? await exa.search(
									subject.query,
									{ ...common, type: "deep", contents: { highlights: true } },
									{ signal },
								)
							: await exa.search(
									subject.query,
									{ ...common, type: params.type ?? "auto", contents: { highlights: true } },
									{ signal },
								);
					return {
						id: subject.id,
						query: subject.query,
						answers: result.decisions?.answers ?? {},
						results: result.results.map((r) => ({
							title: r.title ?? r.url,
							url: r.url,
							highlight: (r as { highlights?: string[] }).highlights?.[0],
						})),
						costDollars: result.costDollars?.total,
						warnings: result.warnings,
					};
				} catch (error) {
					// One subject failing must not sink the batch.
					return {
						id: subject.id,
						query: subject.query,
						answers: {},
						results: [],
						error: error instanceof Error ? error.message : String(error),
					};
				}
			}),
		);

		const isBatch = Boolean(params.subjects?.length);
		const totalCost = runs.reduce((total, run) => total + (run.costDollars ?? 0), 0);

		const content = isBatch
			? [
					`Decisions for ${runs.length} subject${runs.length === 1 ? "" : "s"}`,
					runs
						.map((run) => `## ${run.id} — ${run.query}\n\n${renderDecisionRun(run, false)}`)
						.join("\n\n"),
					`${runs.length} search${runs.length === 1 ? "" : "es"} at $${totalCost.toFixed(4)}.`,
				].join("\n\n")
			: [`Decisions for "${runs[0].query}"`, renderDecisionRun(runs[0], true)].join("\n\n");

		const details: DecisionDetails = isBatch
			? {
					via: "sdk",
					count: runs.length,
					costDollars: totalCost,
					subjects: runs.map((run) => ({ id: run.id, query: run.query })),
				}
			: {
					via: "sdk",
					query: runs[0].query,
					count: Object.keys(runs[0].answers).length,
					answers: runs[0].answers,
					results: runs[0].results.map((r) => ({ title: r.title, url: r.url })),
					costDollars: runs[0].costDollars,
					warnings: runs[0].warnings,
				};

		const structuredContent = {
			via: "sdk" as const,
			count: runs.length,
			costDollars: totalCost,
			runs: runs.map((run) => ({
				id: run.id,
				query: run.query,
				answers: toJsonAnswers(run.answers),
				results: run.results.map((r) => ({
					title: r.title,
					url: r.url,
					highlight: r.highlight ?? null,
				})),
				costDollars: run.costDollars ?? null,
				warnings: run.warnings ?? null,
				error: run.error ?? null,
			})),
		};

		return { content: [{ type: "text", text: content }], details, structuredContent };
	},
});

export default (pi: ExtensionAPI) => {
	pi.registerTool(searchTool);
	pi.registerTool(fetchPageTool);
	pi.registerTool(decideTool);
};
