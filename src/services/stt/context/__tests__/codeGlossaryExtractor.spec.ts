// Essential sanity checks for code glossary extraction
// Run: cd $WORKSPACE_ROOT/src && npx vitest run services/stt/context/__tests__/codeGlossaryExtractor.spec.ts

import { extractCodeGlossary, formatGlossaryAsPrompt } from "../codeGlossaryExtractor"
import type { VisibleCodeContext } from "../../../ghost/types"

describe("extractCodeGlossary", () => {
	it("always includes core Kilocode terms", () => {
		const visibleCode: VisibleCodeContext = {
			timestamp: Date.now(),
			editors: [],
		}

		const glossary = extractCodeGlossary(visibleCode)

		// Core terms should always be present
		expect(glossary.identifiers).toContain("Kilocode")
		expect(glossary.identifiers).toContain("VSCode")
		expect(glossary.identifiers).toContain("TypeScript")
		expect(glossary.identifiers).toContain("Claude")
	})

	it("extracts short identifiers (2 chars or less) in addition to core terms", () => {
		const visibleCode: VisibleCodeContext = {
			timestamp: Date.now(),
			editors: [
				{
					filePath: "/test.ts",
					relativePath: "test.ts",
					languageId: "typescript",
					isActive: true,
					visibleRanges: [
						{
							startLine: 0,
							endLine: 3,
							content: "const id = 42; const db = null;",
						},
					],
					cursorPosition: null,
					selections: [],
					diffInfo: undefined,
				},
			],
		}

		const glossary = extractCodeGlossary(visibleCode)

		// Core terms are present
		expect(glossary.identifiers).toContain("Kilocode")
		// Plus extracted identifiers with 2 or fewer characters
		expect(glossary.identifiers).toContain("id")
		expect(glossary.identifiers).toContain("db")
	})

	it("filters out longer identifiers", () => {
		const visibleCode: VisibleCodeContext = {
			timestamp: Date.now(),
			editors: [
				{
					filePath: "/test.ts",
					relativePath: "test.ts",
					languageId: "typescript",
					isActive: true,
					visibleRanges: [
						{
							startLine: 0,
							endLine: 1,
							content: "const userName = test",
						},
					],
					cursorPosition: null,
					selections: [],
					diffInfo: undefined,
				},
			],
		}

		const glossary = extractCodeGlossary(visibleCode)

		// Longer identifiers are filtered out
		expect(glossary.identifiers).not.toContain("userName")
		expect(glossary.identifiers).not.toContain("test")
		expect(glossary.identifiers).not.toContain("const")
	})

	it("includes core terms even with empty visible code", () => {
		const visibleCode: VisibleCodeContext = {
			timestamp: Date.now(),
			editors: [],
		}

		const glossary = extractCodeGlossary(visibleCode)

		// Should have core terms even without visible code
		expect(glossary.identifiers.length).toBeGreaterThan(0)
		expect(glossary.identifiers).toContain("Kilocode")
	})
})

describe("formatGlossaryAsPrompt", () => {
	it("formats identifiers as natural language prompt", () => {
		const glossary = {
			identifiers: ["id", "db", "io"],
		}

		const prompt = formatGlossaryAsPrompt(glossary)

		// Check format matches current implementation
		expect(prompt).toContain(
			"Context: The user is a software developer. Terms that MAY appear in their speech include:",
		)
		expect(prompt).toContain("id")
		expect(prompt).toContain("db")
		expect(prompt).toContain("io")
	})

	it("returns empty string for empty glossary", () => {
		const glossary = { identifiers: [] }

		const prompt = formatGlossaryAsPrompt(glossary)

		expect(prompt).toBe("")
	})

	it("prioritizes core terms then limits to 50 total terms", () => {
		// Create glossary with core terms + many extracted terms
		const coreTerms = ["Kilocode", "kilo code", "VSCode", "VS Code", "TypeScript"]
		const extractedTerms = Array(100)
			.fill(0)
			.map((_, i) => `identifier${i}`)

		const glossary = {
			identifiers: [...coreTerms, ...extractedTerms],
		}

		const prompt = formatGlossaryAsPrompt(glossary)

		// Core terms should be present
		expect(prompt).toContain("Kilocode")
		expect(prompt).toContain("VSCode")

		// Count total comma-separated terms
		const allTerms = prompt.split("include: ")[1].split(".")
		const termsList = allTerms[0].split(", ")
		expect(termsList.length).toBeLessThanOrEqual(50)
	})
})
