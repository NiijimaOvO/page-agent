/**
 * EventRecorder — Content Script side
 *
 * Listens to user interactions (click, input, change, keydown, scroll)
 * and reports them as RawRecordingEvents to the background script.
 *
 * Improvements over PR #286:
 * 1. Element index refresh is MutationObserver-driven (200ms debounce) instead
 *    of a fixed 3-second interval — catches dynamic DOM changes immediately.
 * 2. Scroll recording covers all scrollable containers (overflow:auto/scroll),
 *    not just window. A MutationObserver watches for new scrollable nodes.
 */

import { PageController } from '@page-agent/page-controller'
import type { ElementDescriptor, RawRecordingEvent } from '@/lib/recording-types'

const DEBUG_PREFIX = '[EventRecorder.content]'

let isRecording = false
let inputDebounceTimers = new Map<EventTarget, ReturnType<typeof setTimeout>>()

// ─── PageController for element indexing ───────────────────────────

let recordingPageController: PageController | null = null
let reindexTimer: ReturnType<typeof setTimeout> | null = null
let domObserver: MutationObserver | null = null

function getRecordingPageController(): PageController {
	if (!recordingPageController) {
		recordingPageController = new PageController({ enableMask: false, viewportExpansion: -1 })
	}
	return recordingPageController
}

/**
 * Refresh all element indices and cache them into dataset.pageAgentIdx.
 * Called on recording start and after DOM mutations.
 */
async function refreshElementIndices(): Promise<void> {
	try {
		const pc = getRecordingPageController()
		await pc.updateTree()
		// Access internal selectorMap to cache indices onto DOM elements
		const selectorMap = (pc as unknown as { selectorMap: Map<number, { ref: unknown }> })
			.selectorMap
		selectorMap.forEach((node, index) => {
			if (node.ref instanceof HTMLElement) {
				node.ref.dataset.pageAgentIdx = String(index)
			}
		})
		console.debug(DEBUG_PREFIX, `Indexed ${selectorMap.size} interactive elements`)
	} catch {
		// Page may not be ready — ignore
	}
}

/** Schedule a debounced reindex after a DOM mutation */
function scheduleReindex(): void {
	if (reindexTimer) clearTimeout(reindexTimer)
	reindexTimer = setTimeout(() => {
		reindexTimer = null
		refreshElementIndices()
	}, 200)
}

function startDomObserver(): void {
	if (domObserver) return
	domObserver = new MutationObserver(() => scheduleReindex())
	domObserver.observe(document.body, { childList: true, subtree: true })
}

function stopDomObserver(): void {
	if (!domObserver) return
	domObserver.disconnect()
	domObserver = null
	if (reindexTimer) {
		clearTimeout(reindexTimer)
		reindexTimer = null
	}
}

// ─── Scrollable Container Tracking ────────────────────────────────

const scrollListeners = new Map<EventTarget, () => void>()

function isScrollable(el: Element): boolean {
	const style = window.getComputedStyle(el)
	return (
		(style.overflow === 'auto' ||
			style.overflow === 'scroll' ||
			style.overflowY === 'auto' ||
			style.overflowY === 'scroll' ||
			style.overflowX === 'auto' ||
			style.overflowX === 'scroll') &&
		el !== document.body &&
		el !== document.documentElement
	)
}

function addScrollListener(target: EventTarget): void {
	if (scrollListeners.has(target)) return

	let lastScrollY = (target as Element).scrollTop ?? 0
	let scrollTimer: ReturnType<typeof setTimeout> | null = null

	const handler = () => {
		if (!isRecording) return
		if (scrollTimer) clearTimeout(scrollTimer)
		scrollTimer = setTimeout(() => {
			const currentY = (target as Element).scrollTop ?? 0
			const delta = currentY - lastScrollY
			if (Math.abs(delta) < 50) return

			sendEvent({
				type: 'scroll',
				data: {
					direction: delta > 0 ? 'down' : 'up',
					pixels: Math.abs(Math.round(delta)),
					container:
						target instanceof Element
							? target.id || target.tagName.toLowerCase()
							: 'window',
				},
			})

			lastScrollY = currentY
			scrollTimer = null
		}, 300)
	}

	scrollListeners.set(target, handler)
	target.addEventListener('scroll', handler, { passive: true })
}

function addAllScrollableContainers(): void {
	// window scroll
	addScrollListener(window)
	// existing containers
	document.querySelectorAll('*').forEach((el) => {
		if (isScrollable(el)) addScrollListener(el)
	})
}

function watchNewScrollableContainers(): void {
	const observer = new MutationObserver((mutations) => {
		for (const mutation of mutations) {
			mutation.addedNodes.forEach((node) => {
				if (!(node instanceof Element)) return
				if (isScrollable(node)) addScrollListener(node)
				node.querySelectorAll('*').forEach((child) => {
					if (isScrollable(child)) addScrollListener(child)
				})
			})
		}
	})
	observer.observe(document.body, { childList: true, subtree: true })
	// store so we can disconnect on stop
	;(window as unknown as { _recScrollObserver?: MutationObserver })._recScrollObserver = observer
}

function removeAllScrollListeners(): void {
	scrollListeners.forEach((handler, target) => {
		target.removeEventListener('scroll', handler)
	})
	scrollListeners.clear()
	const obs = (window as unknown as { _recScrollObserver?: MutationObserver })._recScrollObserver
	if (obs) {
		obs.disconnect()
		delete (window as unknown as { _recScrollObserver?: MutationObserver })._recScrollObserver
	}
}

// ─── Element Descriptor ────────────────────────────────────────────

function buildElementDescriptor(el: Element): ElementDescriptor {
	const tag = el.tagName.toLowerCase()

	let idx: number | undefined
	if (el instanceof HTMLElement && el.dataset.pageAgentIdx) {
		idx = parseInt(el.dataset.pageAgentIdx, 10)
	}

	let text = ''
	if (el instanceof HTMLElement) {
		text = el.isContentEditable
			? (el.textContent ?? '').trim().slice(0, 100)
			: (el.innerText ?? el.textContent ?? '').trim().slice(0, 100)
	}

	const role = el.getAttribute('role') ?? undefined
	const ariaLabel = el.getAttribute('aria-label') ?? undefined
	const placeholder = el.getAttribute('placeholder') ?? undefined
	const name = el.getAttribute('name') ?? undefined
	const selector = buildSelector(el)
	const context = findContext(el)

	return {
		tag,
		...(text && { text }),
		...(role && { role }),
		...(ariaLabel && { ariaLabel }),
		...(placeholder && { placeholder }),
		...(name && { name }),
		...(selector && { selector }),
		...(context && { context }),
		...(idx !== undefined && { idx }),
	}
}

/**
 * Build a stable CSS selector for an element.
 * Priority: data-flowagent-id > data-testid > id > class combination > attr-based
 * Shadow DOM: prefixed with host selector and >>> combinator.
 */
function buildSelector(el: Element): string | undefined {
	try {
		const shadowPrefix = getShadowHostSelector(el)
		const withPrefix = (sel: string) => (shadowPrefix ? `${shadowPrefix} >>> ${sel}` : sel)
		const root = el.getRootNode()
		const doc = root instanceof Document || root instanceof ShadowRoot ? root : document

		// 1. data-flowagent-id (most stable)
		const faid = el.getAttribute('data-flowagent-id')
		if (faid) return withPrefix(`[data-flowagent-id=${JSON.stringify(faid)}]`)

		// 2. data-testid
		const testid = el.getAttribute('data-testid')
		if (testid) return withPrefix(`[data-testid=${JSON.stringify(testid)}]`)

		// 3. id
		if (el.id) {
			const sel = `#${CSS.escape(el.id)}`
			if (doc.querySelectorAll(sel).length === 1) return withPrefix(sel)
		}

		// 4. tag + stable class combination
		const tag = el.tagName.toLowerCase()
		const classes = Array.from(el.classList)
			.filter(
				(c) =>
					!c.startsWith('css-') &&
					!c.startsWith('__') &&
					!/^[a-z]{1,2}-[a-z0-9]{5,}$/.test(c) && // hash-like
					c.length < 40
			)
			.slice(0, 3)
		if (classes.length > 0) {
			const sel = `${tag}.${classes.map((c) => CSS.escape(c)).join('.')}`
			try {
				if (doc.querySelectorAll(sel).length === 1) return withPrefix(sel)
			} catch {
				// Invalid selector
			}
		}

		// 5. tag + attribute
		const stableAttrs = ['name', 'type', 'role', 'aria-label', 'placeholder']
		for (const attr of stableAttrs) {
			const val = el.getAttribute(attr)
			if (!val) continue
			const sel = `${tag}[${attr}=${JSON.stringify(val)}]`
			try {
				if (doc.querySelectorAll(sel).length === 1) return withPrefix(sel)
			} catch {
				// Invalid selector
			}
		}

		return undefined
	} catch {
		return undefined
	}
}

function getShadowHostSelector(el: Element): string | undefined {
	try {
		const root = el.getRootNode()
		if (root instanceof ShadowRoot && root.host) {
			const host = root.host
			if (host.id) return `#${CSS.escape(host.id)}`
			const tag = host.tagName.toLowerCase()
			if (tag.includes('-')) return tag // custom elements have unique tag names
		}
		return undefined
	} catch {
		return undefined
	}
}

function findContext(el: Element): string | undefined {
	const landmarkTags = new Set(['header', 'nav', 'main', 'aside', 'footer'])
	const landmarkRoles = new Set([
		'banner', 'navigation', 'main', 'search', 'dialog', 'alertdialog',
		'complementary', 'contentinfo', 'form', 'region',
	])

	let current: Element | null = el.parentElement
	let depth = 0

	while (current && depth < 15) {
		const tagLower = current.tagName.toLowerCase()
		const role = current.getAttribute('role')

		if (landmarkTags.has(tagLower) || (role && landmarkRoles.has(role))) {
			return current.getAttribute('aria-label') ?? tagLower
		}
		if (/^h[1-6]$/.test(tagLower)) {
			return ((current as HTMLElement).innerText ?? '').trim().slice(0, 50) || tagLower
		}

		// Cross shadow DOM boundary
		if (!current.parentElement) {
			const r = current.getRootNode()
			if (r instanceof ShadowRoot && r.host) {
				current = r.host
				continue
			}
		}

		current = current.parentElement
		depth++
	}

	return undefined
}

// ─── Resolve Event Target ──────────────────────────────────────────

function resolveTarget(e: Event): Element | null {
	// composedPath()[0] gives the actual target even across shadow boundaries
	const path = e.composedPath()
	if (path.length > 0 && path[0] instanceof Element) return path[0]
	return e.target instanceof Element ? e.target : null
}

// ─── Send Event to Background ──────────────────────────────────────

function sendEvent(
	event: Omit<RawRecordingEvent, 'timestamp' | 'url' | 'title' | 'tabId'>
): void {
	if (!isRecording) return
	try {
		const rawEvent: Omit<RawRecordingEvent, 'tabId'> = {
			...event,
			timestamp: Date.now(),
			url: window.location.href,
			title: document.title,
		}
		chrome.runtime
			.sendMessage({ type: 'RECORDING_CONTROL', action: 'recording_event', payload: rawEvent })
			.catch((err) => {
				console.debug(DEBUG_PREFIX, 'Failed to send event:', err)
			})
	} catch (err) {
		console.debug(DEBUG_PREFIX, 'Error building event:', err)
	}
}

// ─── Event Handlers ────────────────────────────────────────────────

function handleClick(e: MouseEvent): void {
	if (!isRecording) return
	const target = resolveTarget(e)
	if (!target) return

	sendEvent({
		type: 'click',
		el: buildElementDescriptor(target),
		data:
			target instanceof HTMLInputElement && target.type === 'file'
				? { fileInput: true }
				: undefined,
	})
}

function handleInput(e: Event): void {
	if (!isRecording) return
	const target = resolveTarget(e)
	if (!target) return

	if (target instanceof HTMLElement && target.isContentEditable) {
		const existing = inputDebounceTimers.get(target)
		if (existing) clearTimeout(existing)
		inputDebounceTimers.set(
			target,
			setTimeout(() => {
				inputDebounceTimers.delete(target)
				sendEvent({
					type: 'input',
					el: buildElementDescriptor(target),
					data: { value: target.textContent ?? '' },
				})
			}, 500)
		)
		return
	}

	if (!('value' in target)) return
	const inputTarget = target as HTMLInputElement | HTMLTextAreaElement
	if (inputTarget instanceof HTMLInputElement && inputTarget.type === 'file') return

	const existing = inputDebounceTimers.get(inputTarget)
	if (existing) clearTimeout(existing)
	inputDebounceTimers.set(
		inputTarget,
		setTimeout(() => {
			inputDebounceTimers.delete(inputTarget)
			sendEvent({
				type: 'input',
				el: buildElementDescriptor(inputTarget),
				data: { value: inputTarget.value },
			})
		}, 500)
	)
}

function handleChange(e: Event): void {
	if (!isRecording) return
	const target = resolveTarget(e)
	if (!target) return

	if (target instanceof HTMLInputElement && target.type === 'file') {
		const files = target.files
		if (files && files.length > 0) {
			const fileNames = Array.from(files).map((f) => f.name)
			sendEvent({
				type: 'input',
				el: buildElementDescriptor(target),
				data: { value: fileNames.join(', '), fileUpload: true, fileNames },
			})
		}
		return
	}

	if (target.tagName.toLowerCase() !== 'select') return
	const selectTarget = target as HTMLSelectElement
	sendEvent({
		type: 'select',
		el: buildElementDescriptor(selectTarget),
		data: { value: selectTarget.value },
	})
}

const SPECIAL_KEYS = new Set([
	'Enter', 'Escape', 'Tab', 'Backspace', 'Delete',
	'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
	'Home', 'End', 'PageUp', 'PageDown',
])

function handleKeyDown(e: KeyboardEvent): void {
	if (!isRecording) return
	const hasModifier = e.ctrlKey || e.metaKey || e.altKey
	if (!SPECIAL_KEYS.has(e.key) && !hasModifier) return

	const modifiers: string[] = []
	if (e.ctrlKey) modifiers.push('Ctrl')
	if (e.metaKey) modifiers.push('Meta')
	if (e.altKey) modifiers.push('Alt')
	if (e.shiftKey) modifiers.push('Shift')

	const target = resolveTarget(e)
	sendEvent({
		type: 'keypress',
		el: target ? buildElementDescriptor(target) : undefined,
		data: {
			key: e.key,
			...(modifiers.length > 0 && { modifiers }),
		},
	})
}

// ─── Recording Lifecycle ──────────────────────────────────────────

function startRecording(): void {
	if (isRecording) return
	isRecording = true

	// Initial index + MutationObserver-driven reindex
	refreshElementIndices()
	startDomObserver()

	// Scroll listeners for window + all scrollable containers
	addAllScrollableContainers()
	watchNewScrollableContainers()

	document.addEventListener('click', handleClick, { capture: true })
	document.addEventListener('input', handleInput, { capture: true })
	document.addEventListener('change', handleChange, { capture: true })
	document.addEventListener('keydown', handleKeyDown, { capture: true })

	console.debug(DEBUG_PREFIX, 'Recording started')
}

function stopRecording(): void {
	if (!isRecording) return
	isRecording = false

	stopDomObserver()
	removeAllScrollListeners()

	document.removeEventListener('click', handleClick, { capture: true })
	document.removeEventListener('input', handleInput, { capture: true })
	document.removeEventListener('change', handleChange, { capture: true })
	document.removeEventListener('keydown', handleKeyDown, { capture: true })

	if (recordingPageController) {
		recordingPageController.dispose()
		recordingPageController = null
	}

	for (const timer of inputDebounceTimers.values()) clearTimeout(timer)
	inputDebounceTimers.clear()

	console.debug(DEBUG_PREFIX, 'Recording stopped')
}

// ─── Init ──────────────────────────────────────────────────────────

export function initEventRecorder(): void {
	chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
		if (message.type !== 'RECORDING_CONTROL') return

		switch (message.action) {
			case 'start':
				startRecording()
				sendResponse({ success: true })
				break
			case 'stop':
				stopRecording()
				sendResponse({ success: true })
				break
			case 'status':
				// Background informs us about current recording state
				if (message.payload?.isRecording) {
					startRecording()
				} else {
					stopRecording()
				}
				sendResponse({ success: true })
				break
			default:
				break
		}
	})

	// On load, check if recording is already active (e.g., page reload during recording)
	chrome.runtime
		.sendMessage({ type: 'RECORDING_CONTROL', action: 'query_status' })
		.then((response: unknown) => {
			if ((response as { isRecording?: boolean })?.isRecording) {
				startRecording()
			}
		})
		.catch(() => {
			// Background not ready yet — ignore
		})

	console.debug(DEBUG_PREFIX, 'Event recorder initialized')
}
