/**
 * Splitting a policy document into passages: one rule per passage.
 *
 * Every rule line keeps its real 1-based line number in the document, so a
 * search result can cite `returns.md` line 5 and a person can open the file
 * and check it. Blank lines, Markdown headings and horizontal rules are not
 * rules, so they do not become passages; their line numbers still count.
 *
 * Self-contained so both the Worker (add_policy_document) and the local embed
 * script import this exact splitter and produce the same passages.
 */

export const MAX_POLICY_DOCUMENT_CHARS = 8_000;
export const MAX_POLICY_PASSAGES = 100;

export type PolicyPassageInput = {
  /** The real 1-based line number in the source document. */
  line: number;
  content: string;
};

const HEADING = /^#{1,6}\s+\S/;
const RULE = /^(?:-{3,}|\*{3,}|_{3,})$/;

export function splitPolicyPassages(text: string): PolicyPassageInput[] {
  const passages: PolicyPassageInput[] = [];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");

  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (!trimmed) continue;
    if (HEADING.test(trimmed)) continue;
    if (RULE.test(trimmed)) continue;
    passages.push({ line: index + 1, content: trimmed });
  }

  return passages;
}

/** The first Markdown `# Title` line, or the supplied fallback. */
export function policyTitle(text: string, fallback: string): string {
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const match = /^#\s+(.+?)\s*#*\s*$/.exec(line.trim());
    if (match?.[1]) return match[1].trim().slice(0, 200);
  }
  const trimmed = fallback.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 200) : "Untitled policy";
}
