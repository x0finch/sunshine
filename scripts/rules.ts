// Shows an agent the rule file that goes with what it is about to do, whether it would look or not.
// Claude Code calls it at each of these moments (`.claude/settings.json`) with the event on stdin:
//
//   message  the owner wrote: REVIEW.md where he asks for a review; what follows is a new piece of work
//   work     a tool is about to be used: CLAUDE.md, once for each message
//   code     one of them touches code: CODING.md, once
//   page     one of them touches a page: DESIGN.md and PAGES.md, once
//   forget   the conversation was compacted: everything is shown again when its moment comes

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type HookEvent = {
  session_id: string;
  prompt?: string;
  tool_input?: { file_path?: string; command?: string };
};

const root = join(import.meta.dirname, "..");
const asksForReview = /review|评审|审查|审计|审核|\bpr\s*#?\d+/i;
const isCode = /\.(ts|tsx|css)\b/;
const isPage = /(apps\/console|packages\/kit)\//;

const event: HookEvent = JSON.parse(readFileSync(0, "utf8"));
const touched = `${event.tool_input?.file_path ?? ""} ${event.tool_input?.command ?? ""}`;

const markOf = (moment: string) => join(tmpdir(), `sunshine-rules-${event.session_id}-${moment}`);
const forget = (moment: string) => rmSync(markOf(moment), { force: true });

/** Whether this is the first time, and from now on it is not. Tools used at once count as one. */
function first(moment: string): boolean {
  try {
    writeFileSync(markOf(moment), "", { flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

function show(hookEventName: string, files: string[]) {
  const texts = files.map((file) => `${file}:\n\n${readFileSync(join(root, file), "utf8")}`);
  const additionalContext = texts.join("\n");
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } }));
}

const moments: Record<string, () => void> = {
  message() {
    forget("work");
    if (asksForReview.test(event.prompt ?? "")) show("UserPromptSubmit", ["REVIEW.md"]);
  },
  work() {
    if (first("work")) show("PreToolUse", ["CLAUDE.md"]);
  },
  code() {
    if (isCode.test(touched) && first("code")) show("PreToolUse", ["CODING.md"]);
  },
  page() {
    const files = ["apps/console/DESIGN.md", "apps/console/PAGES.md"];
    if (isPage.test(touched) && first("page")) show("PreToolUse", files);
  },
  forget() {
    for (const moment of ["work", "code", "page"]) forget(moment);
  },
};

const name = process.argv[2] ?? "";
const moment = moments[name];
if (!moment) throw new Error(`rules.ts knows no "${name}": ${Object.keys(moments).join(", ")}`);
moment();
