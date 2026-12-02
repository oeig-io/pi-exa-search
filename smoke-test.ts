// Temporary smoke test: exercise the registered tools against the live Exa API.
import extension from "./index.ts";

const tools: Record<string, any> = {};
const pi = { registerTool: (tool: any) => { tools[tool.name] = tool; } };
extension(pi as any);

const which = process.argv[2] ?? "web_decide";

if (which === "web_decide") {
	const result = await tools.web_decide.execute(
		"smoke",
		{
			query: "Exa Decisions API documentation",
			questions: [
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
			],
			decisionPrompt: "Answer about Exa, the company that runs the search API.",
			numResults: 5,
		},
		undefined,
	);
	console.log(result.content[0].text);
	console.log("\n--- details ---");
	console.log(JSON.stringify(result.details, null, 1).slice(0, 1500));
} else if (which === "web_search") {
	const result = await tools.web_search.execute(
		"smoke",
		{ query: "Exa Decisions API", numResults: 3, type: "auto" },
		undefined,
	);
	console.log(result.content[0].text);
} else if (which === "fetch_page") {
	const result = await tools.fetch_page.execute(
		"smoke",
		{ urls: ["https://exa.ai/docs/search/decisions.md"], maxCharacters: 800 },
		undefined,
	);
	console.log(result.content[0].text);
} else if (which === "validate") {
	const result = await tools.web_decide.execute(
		"smoke",
		{
			query: "test",
			questions: [
				{ name: "bad name!", type: "noul", instructions: "x" },
				{ name: "one", type: "choice", instructions: "y", options: [{ option: "a", when: "b" }] },
			],
		},
		undefined,
	);
	console.log(result.content[0].text);
}
