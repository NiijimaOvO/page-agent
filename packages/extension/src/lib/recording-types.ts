/**
 * Types for the recording & replay feature.
 */

/** Raw event captured by the content script and forwarded to background. */
export interface RawRecordingEvent {
	type:
		| 'click'
		| 'input'
		| 'select'
		| 'keypress'
		| 'scroll'
		| 'navigate'
		| 'newTab'
		| 'switchTab'
		| 'closeTab'
	timestamp: number
	url: string
	title: string
	tabId: number
	el?: ElementDescriptor
	data?: Record<string, unknown>
}

/** Describes the element involved in a recorded action. */
export interface ElementDescriptor {
	tag: string
	text?: string
	role?: string
	ariaLabel?: string
	placeholder?: string
	name?: string
	/** Best-effort CSS selector (stable id / data-testid / class-based) */
	selector?: string
	/** Nearest landmark or heading for context */
	context?: string
	/** highlightIndex from PageController, cached in dataset.pageAgentIdx */
	idx?: number
}

/** A single processed step in a recording. */
export interface RecordedStep {
	el?: ElementDescriptor
	act: {
		type:
			| 'click'
			| 'input'
			| 'select'
			| 'keypress'
			| 'scroll'
			| 'navigate'
			| 'newTab'
			| 'switchTab'
			| 'closeTab'
		/** Text value for input/select actions */
		value?: string
		/** Key name for keypress actions */
		key?: string
		/** Modifier keys (Ctrl, Meta, Alt, Shift) */
		modifiers?: string[]
		/** Scroll direction */
		direction?: 'up' | 'down'
		/** Scroll amount in pixels */
		pixels?: number
		/** Named parameter for @-reference parameterization */
		param?: string
	}
	url: string
	timestamp: number
}

/** A complete recording with metadata. */
export interface Recording {
	id: string
	name: string
	description?: string
	steps: RecordedStep[]
	createdAt: number
	/** Tracks async LLM auto-naming status */
	autoNamingStatus?: 'pending' | 'done'
}
