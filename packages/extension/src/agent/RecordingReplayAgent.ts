/**
 * RecordingReplayAgent
 *
 * Converts a Recording into a { task, systemInstruction } pair for PageAgentCore.
 * The recording becomes a compact "plan" injected via systemInstruction.
 * LLM reads the plan + observes the actual page → adaptive execution.
 * Zero changes to PageAgentCore.
 */

import type { Recording, RecordedStep, ElementDescriptor } from '@/lib/recording-types'

export interface ReplayOptions {
	recording: Recording
	/** Natural language appended by the user via @-mention, e.g. "this time search for 人工智能" */
	userInstruction?: string
	/** Named parameter substitutions, e.g. { customerName: "张三" } */
	params?: Record<string, string>
}

// ─── Step Formatting ───────────────────────────────────────────────

function describeElement(el: ElementDescriptor | undefined): string {
	if (!el) return 'element'
	const parts: string[] = []

	if (el.text) parts.push(`"${el.text}"`)
	if (el.ariaLabel && !el.text) parts.push(`"${el.ariaLabel}"`)
	if (el.role) parts.push(el.role)
	else if (el.tag !== 'div' && el.tag !== 'span') parts.push(el.tag)
	if (el.placeholder && !el.text && !el.ariaLabel) parts.push(`[placeholder="${el.placeholder}"]`)
	if (el.name) parts.push(`[name=${el.name}]`)
	if (el.selector && !el.name && !el.placeholder) parts.push(`(${el.selector})`)

	return parts.join(' ') || el.tag
}

/** Format a single step into a compact one-line string (~10 tokens/step) */
function formatStep(step: RecordedStep, index: number): string {
	const prefix = `[${index + 1}]`
	const { act, el } = step
	const idxNote = el?.idx !== undefined ? ` (index:${el.idx})` : ''
	const ctxNote = el?.context ? ` in ${el.context}` : ''

	switch (act.type) {
		case 'click': {
			return `${prefix} click ${describeElement(el)}${idxNote}${ctxNote}`
		}
		case 'input': {
			const value = act.param
				? `[PARAM:${act.param}]`
				: `"${act.value ?? ''}"`
			return `${prefix} type ${value} → ${describeElement(el)}${idxNote}${ctxNote}`
		}
		case 'select': {
			const value = act.param ? `[PARAM:${act.param}]` : `"${act.value ?? ''}"`
			return `${prefix} select ${value} → ${describeElement(el)}${idxNote}${ctxNote}`
		}
		case 'keypress': {
			const mods = act.modifiers?.length ? `${act.modifiers.join('+')}+` : ''
			return `${prefix} press ${mods}${act.key ?? ''}${ctxNote}`
		}
		case 'scroll': {
			return `${prefix} scroll ${act.direction ?? 'down'} ${act.pixels ?? ''}px${ctxNote}`
		}
		case 'navigate': {
			return `${prefix} navigate to ${step.url}`
		}
		case 'newTab': {
			return `${prefix} open new tab`
		}
		case 'switchTab': {
			return `${prefix} switch tab`
		}
		case 'closeTab': {
			return `${prefix} close tab`
		}
		default: {
			return `${prefix} ${act.type}`
		}
	}
}

// ─── Param Substitution ────────────────────────────────────────────

function applyParams(steps: RecordedStep[], params: Record<string, string>): RecordedStep[] {
	return steps.map((step) => {
		if (!step.act.param || !params[step.act.param]) return step
		return {
			...step,
			act: { ...step.act, value: params[step.act.param] },
		}
	})
}

// ─── Replay Prompt Template ────────────────────────────────────────

const REPLAY_SYSTEM_PROMPT = `You are replaying a recorded sequence of browser actions. Follow the plan below step-by-step.

ELEMENT LOCATION RULES:
1. Each step may include (index:N) — this is the PageController highlightIndex at recording time.
   Always try to use (index:N) first by clicking/typing on element [N] in the current page tree.
2. If the index does not match the expected element (text/role mismatch), fall back to semantic
   matching: use text content, aria-label, placeholder, name, or selector from the step description.
3. If a step contains [PARAM:xxx], the value has been substituted from the user's instruction.
4. If the user instruction modifies specific steps, follow the user instruction for those steps
   and keep the rest of the plan unchanged.
5. After each action, verify the page state before proceeding to the next step.
6. If a step fails after retrying with semantic matching, skip it and continue with the next step.
   Report skipped steps at the end.

RECORDING NAME: {{name}}
RECORDING DESCRIPTION: {{description}}
STEP COUNT: {{count}}

RECORDED PLAN:
{{steps}}
{{userInstructionSection}}`

// ─── Main Export ───────────────────────────────────────────────────

export function buildReplayTask(opts: ReplayOptions): { task: string; systemInstruction: string } {
	const { recording, userInstruction, params } = opts

	// Apply param substitutions if provided
	const steps = params ? applyParams(recording.steps, params) : recording.steps

	// Format step list
	const stepLines = steps.map((step, i) => formatStep(step, i)).join('\n')

	// User instruction section
	const userInstructionSection = userInstruction
		? `\nUSER INSTRUCTION (overrides matching steps):\n${userInstruction}`
		: ''

	const systemInstruction = REPLAY_SYSTEM_PROMPT
		.replace('{{name}}', recording.name)
		.replace('{{description}}', recording.description ?? '(none)')
		.replace('{{count}}', String(steps.length))
		.replace('{{steps}}', stepLines)
		.replace('{{userInstructionSection}}', userInstructionSection)

	// Build the task string
	const task = userInstruction
		? `Replay recording "${recording.name}" with modification: ${userInstruction}`
		: `Replay recording "${recording.name}" (${steps.length} steps)`

	return { task, systemInstruction }
}
