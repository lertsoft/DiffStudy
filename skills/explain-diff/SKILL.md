---
name: explain-diff
description: Explain a code change, diff, commit, branch, or pull request with a guided walkthrough, concrete examples, diagrams, and a quiz. Produces self-contained HTML by default or a Notion page on request.
---

# Explain Diff

Explain what changed, why it matters, and how the new behavior works. Use the same narrative and quiz whether the output is HTML or Notion.

## Establish the scope

- Use the diff, commits, branches, or pull request the user names. If they refer to their current changes, inspect staged and unstaged diffs and identify relevant untracked files separately. State what is being compared.
- Read the surrounding code, relevant callers, and tests. Establish the before-and-after behavior, including the important paths that did not change. Cite useful files and symbols. Distinguish the stated rationale from what you infer from the code.
- Default to a local HTML file. Use Notion when the user requests a Notion page. If they want both, use one outline and the same quiz for both outputs.

## Build the explanation

1. **Background:** Start with the concepts and system context a newcomer needs. Mark the primer as skippable, then narrow to the components and behavior relevant to this change.
2. **Intuition:** Explain the core idea before the implementation details. Walk through a small, concrete before-and-after example with toy data. Use callouts for unfamiliar concepts and consequential edge cases.
3. **Code walkthrough:** Group changes by behavior or responsibility and follow a meaningful execution or data flow. Point readers to key files or symbols. Explain what the tests establish and call out tradeoffs, compatibility changes, or unchecked behavior that matter.
4. **Quiz:** Write five medium-difficulty multiple-choice questions grounded in the actual change. Test understanding of the behavior and tradeoffs rather than recall of names or line numbers. Give feedback for every option that explains why it is right or wrong.

Write in direct, engaging prose with smooth transitions. Reuse a small set of diagram patterns when they help: for example, a simplified UI to show what the user sees, or a data-flow diagram annotated with toy values. Avoid ASCII diagrams.

## Deliver the requested format

### HTML

- Create one responsive, self-contained page with inline CSS and JavaScript, a linked table of contents, and the four sections in order. Keep it a single scrolling page. Use simple HTML and CSS for diagrams.
- Render the quiz with keyboard-accessible controls that reveal feedback on selection. Escape source text when embedding it in HTML and use `<pre><code>` for snippets. Verify that the rendered styles preserve whitespace and that the table of contents and quiz controls work.
- Save to a writable artifact directory outside the repository as `YYYY-MM-DD-explanation-<slug>.html`, using today's local date. Return the file path.

### Notion

- Use the Notion MCP tools to create a new page in the requested location. Use native headings, callouts, and code blocks; use supported diagrams or labeled block and table layouts to show flows. Put each quiz option in a toggle with its feedback inside.
- Return the new page URL. If Notion MCP access or a required page location is missing, report the blocker. When HTML was also requested, still deliver the local file.
