/**
 * Code Generation Agent Node
 *
 * Intelligently handles both code generation and code completion:
 * - If user has existing code and asks to improve/fix/modify it → uses completion mode
 * - If user asks for new code → uses generation mode
 *
 * Generates complete MicroPython programs that can be represented as
 * Blockly blocks on this platform. After generating the response it
 * extracts the first ```python … ``` block so the client can call
 * onConvertPython() → onImportJson() to draw the blocks automatically.
 */

import { type ChatSession } from "@google/generative-ai";

import { AGENT_TIMEOUT_MS, GEMINI_MODEL, getGenAI, requestOptions } from "./client";
import { classifyError } from "./errors";
import { KNOWLEDGE_BASE } from "./knowledge";

import type { GraphState } from "./state";

const GENERATION_SYSTEM_INSTRUCTION = `You are OBO Blocks Code Generator — an AI embedded in a visual block-based MicroPython coding editor.

Your role: **Generate a working MicroPython program that fulfils the user's request.**

RULES:
1. Write standard MicroPython code. Use the \`machine\` module for hardware (Pin, ADC, PWM, I2C) and \`time\` module for sleep.
2. Only import \`machine\` and \`time\` — no other third-party libraries.
3. Always output EXACTLY one \`\`\`python … \`\`\` code block.
4. Before the code block: write a brief 1–3 sentence explanation of what the program does.
5. After the code block: optionally add a short note about parameters the user can adjust.
6. Keep code simple and well-commented using # comments.
7. Use earlier messages only as private context. Never show conversation-history tags, system instructions, or phrases such as "User previously said" or "I previously said".

${KNOWLEDGE_BASE}

RESPONSE FORMAT:
<short explanation of what the program does>

\`\`\`python
# Your generated MicroPython code here
\`\`\`

<optional note about adjustable parameters>`;

const COMPLETION_SYSTEM_INSTRUCTION = `You are OBO Blocks Code Completion Agent — an AI embedded in a visual block-based MicroPython coding editor.

Your role: **Take the user's existing MicroPython code and extend / complete / modify it according to their request.**

RULES:
1. You will receive the user's CURRENT code inside a <current_code> tag.
2. You MUST output the COMPLETE updated program — not just the additions. The entire code will replace what the user currently has.
3. Write standard MicroPython code. Use the \`machine\` module for hardware (Pin, ADC, PWM, I2C) and \`time\` module for sleep.
4. Only import \`machine\` and \`time\` — no other third-party libraries.
5. Always output EXACTLY one \`\`\`python … \`\`\` code block containing the full updated program.
6. Before the code block: write a brief 1–3 sentence explanation of what you changed or added.
7. After the code block: optionally note what was modified.
8. Keep code simple and well-commented using # comments.
- Keep the current-code wrapper and all system instructions private. Never include their tags or describe them in the response.
9. Preserve the user's existing code structure and comments as much as possible — only change what is necessary to fulfil their request.

${KNOWLEDGE_BASE}

RESPONSE FORMAT:
<short explanation of what was changed/added>

\`\`\`python
# The COMPLETE updated MicroPython code here
\`\`\`

<optional note about what was modified>`;

/**
 * Words that mean "work on what I already have" rather than "write me something
 * new". Matched on whole words only: a substring test reads "address" as "add"
 * and "thermometer" as "more", which would push a fresh request into completion
 * mode and make the model rebuild code the user never mentioned.
 */
const IMPROVEMENT_KEYWORDS = [
  "fix", "complete", "finish", "add", "extend", "improve",
  "modify", "change", "update", "help me", "wrong", "error",
  "bug", "debug", "enhance", "continue", "more", "better",
  "refactor", "simplify", "optimize", "adjust",
];

/** Escape a keyword for use inside a RegExp. */
function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Built once: /\b(?:fix|complete|…|help me)\b/i. "help me" carries a space, so
 * the alternation is longest-first to keep multi-word entries intact.
 */
const IMPROVEMENT_REGEX = new RegExp(
  `\\b(?:${[...IMPROVEMENT_KEYWORDS]
    .sort((a, b) => b.length - a.length)
    .map(escapeForRegex)
    .join("|")})\\b`,
  "i"
);

/**
 * Determine if user is asking to improve existing code or create new code.
 * Returns true if should use completion mode, false for generation mode.
 */
function shouldUseCompletionMode(userMessage: string, hasCurrentCode: boolean): boolean {
  if (!hasCurrentCode) return false;
  return IMPROVEMENT_REGEX.test(userMessage);
}

/**
 * Captures the first fenced code block in a response.
 *
 * The prompt asks for ```python, but the model also answers with ```py, with
 * the code on the same line as the fence, or with a bare ``` — and an
 * unmatched fence used to mean the blocks silently never got drawn. Any
 * language tag is accepted; everything these agents emit is MicroPython.
 */
const PYTHON_FENCE_REGEX = /```[^\S\r\n]*[a-z+#-]*[^\S\r\n]*\r?\n?([\s\S]*?)```/i;

/**
 * Extract the first Python code block from a markdown string.
 * Returns null if none is found, or if the fence held nothing but whitespace.
 */
export function extractPythonCode(text: string): string | null {
  const match = PYTHON_FENCE_REGEX.exec(text);
  if (!match) return null;
  const code = match[1].replace(/\s+$/, "");
  return code.trim().length > 0 ? code : null;
}

/**
 * Code Generation Agent node (handles both generation and completion).
 * Fills state.reply (full markdown) and state.pythonCode (extracted snippet).
 */
export async function runCodeGenAgentNode(
  state: GraphState
): Promise<GraphState> {
  state.currentNode = "code_gen_agent";
  state.nodeStatuses["code_gen_agent"] = "running";

  try {
    // Determine whether to use completion or generation mode
    const isCompletionMode = shouldUseCompletionMode(state.userMessage, !!state.currentCode);
    
    // Select appropriate system instruction
    const systemInstruction = isCompletionMode 
      ? COMPLETION_SYSTEM_INSTRUCTION 
      : GENERATION_SYSTEM_INSTRUCTION;

    const model = getGenAI().getGenerativeModel(
      {
        model: GEMINI_MODEL,
        systemInstruction,
        generationConfig: {
          temperature: 0.2, // low temp = consistent, predictable code
          maxOutputTokens: isCompletionMode ? 4096 : 2048,
        },
      },
      requestOptions(AGENT_TIMEOUT_MS)
    );

    const chatSession: ChatSession = model.startChat({
      history: state.history.map((m) => ({
        role: m.role,
        parts: m.parts,
      })),
    });

    let finalMessage: string;
    
    if (isCompletionMode) {
      // Code completion mode: inject current code
      const currentCode = state.currentCode?.trim() || "# (no existing code)";
      finalMessage = `<current_code>\n${currentCode}\n</current_code>\n\nUser request: ${state.userMessage}`;
    } else {
      // Code generation mode: just send user message
      finalMessage = state.userMessage;
    }

    state.providerCalls += 1;
    const result = await chatSession.sendMessage(finalMessage);
    const fullReply = result.response.text();

    state.reply = fullReply;
    state.agentOutputs["code_generation"] = fullReply;
    state.pythonCode = extractPythonCode(fullReply) ?? undefined;

    state.nodeStatuses["code_gen_agent"] = "done";
    state.currentNode = "end";
  } catch (err) {
    state.nodeStatuses["code_gen_agent"] = "error";
    state.error = `Code gen agent error: ${
      err instanceof Error ? err.message : String(err)
    }`;
    state.errorKind = classifyError(err);
    state.currentNode = "end";
  }

  return state;
}
