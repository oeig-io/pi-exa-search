// Temporary smoke test: exercise the registered tools against the live Exa API.
import extension from "./index.ts";

const tools: Record<string, any> = {};
const pi = { registerTool: (tool: any) => { tools[tool.name] = tool; } };
extension(pi as any);

const which = process.argv[2] ?? "web_decide";

const questions = [
	{
		name: "is_official_doc",
		type: "noul",
		instructions: "Is this page the official Exa documentation for Decisions?",
	},
	{
		name: "pricing",
		type: "choice",
		instructions: "How is Exa Decisions priced?",
		options: [
			{ option: "free", when: "Decisions cost nothing beyond the price of the search" },
			{ option: "paid", when: "Decisions cost extra per question" },
		],
	},
	{
		name: "evidence_quality",
		type: "score",
		instructions: "How completely does this page document the decisions parameter?",
		levels: ["Unclear", "Somewhat", "Clear", "Exhaustive"],
	},
];

if (which === "web_decide") {
	const result = await tools.web_decide.execute(
		"smoke",
		{
			query: "Exa Decisions API documentation",
			questions,
			decisionPrompt: "Answer about Exa, the company that runs the search API.",
			numResults: 5,
		},
		undefined,
	);
	console.log(result.content[0].text);
	console.log("\n--- structuredContent ---");
	console.log(JSON.stringify(result.structuredContent, null, 1).slice(0, 1800));
} else if (which === "batch") {
	const result = await tools.web_decide.execute(
		"smoke",
		{
			subjects: [
				{
					id: "exa",
					query: "Exa (https://exa.ai) search API company",
					decisionPrompt: "Answer about Exa, the company at https://exa.ai.",
				},
				{
					id: "litellm",
					query: "LiteLLM (https://litellm.ai) company",
					decisionPrompt: "Answer about LiteLLM, the company at https://litellm.ai.",
				},
			],
			questions,
			numResults: 3,
		},
		undefined,
	);
	console.log(result.content[0].text);
	console.log("\n--- structuredContent (runs) ---");
	const sc = result.structuredContent;
	console.log(JSON.stringify({
		via: sc.via,
		count: sc.count,
		costDollars: sc.costDollars,
		runs: sc.runs.map((r: any) => ({
			id: r.id,
			query: r.query,
			answers: r.answers,
			resultCount: r.results.length,
			firstTitle: r.results[0]?.title,
			hasHighlight: Boolean(r.results[0]?.highlight),
			costDollars: r.costDollars,
			error: r.error,
		})),
	}, null, 1));
} else if (which === "web_search") {
	const result = await tools.web_search.execute(
		"smoke",
		{ query: "Exa Decisions API", numResults: 3, type: "auto" },
		undefined,
	);
	console.log(result.content[0].text);
	console.log("\n--- structuredContent ---");
	console.log(JSON.stringify(result.structuredContent, null, 1));
} else if (which === "fetch_page") {
	const result = await tools.fetch_page.execute(
		"smoke",
		{ urls: ["https://exa.ai/docs/search/decisions.md"], maxCharacters: 800 },
		undefined,
	);
	console.log(result.content[0].text);
	console.log("\n--- structuredContent ---");
	console.log(JSON.stringify(result.structuredContent, null, 1));
} else if (which === "validate") {
	for (const [label, request] of [
		[
			"bad question name and too few options",
			{
				query: "test",
				questions: [
					{ name: "bad name!", type: "noul", instructions: "x" },
					{ name: "one", type: "choice", instructions: "y", options: [{ option: "a", when: "b" }] },
				],
			},
		],
		[
			"query and subjects together",
			{ query: "test", subjects: [{ id: "a", query: "b" }], questions },
		],
		[
			"neither query nor subjects",
			{ questions },
		],
		[
			"duplicate subject ids",
			{
				subjects: [
					{ id: "same", query: "a" },
					{ id: "same", query: "b" },
				],
				questions,
			},
		],
	] as const) {
		const result = await tools.web_decide.execute("smoke", request as any, undefined);
		console.log(`--- ${label} ---`);
		console.log(result.content[0].text);
		console.log(`isError: ${result.isError} | errors: ${JSON.stringify(result.structuredContent.errors)}`);
	}
}
