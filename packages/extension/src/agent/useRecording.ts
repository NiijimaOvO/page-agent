/**
 * useRecording — React hook for managing the recording lifecycle.
 *
 * Handles:
 * - start/stop recording via background script messages
 * - collecting RecordedStep events from content scripts via sidepanel messages
 * - persisting recordings to IndexedDB
 * - async auto-naming after stop
 * - replay via buildReplayTask + useAgent.execute
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { RecordedStep, RawRecordingEvent, Recording } from '@/lib/recording-types'
import {
	saveRecording,
	listRecordings,
	updateRecording,
	deleteRecording as dbDeleteRecording,
} from '@/lib/recordings-db'
import { buildReplayTask } from './RecordingReplayAgent'

// ─── Auto-naming (mock — replace with real LLM call as needed) ─────

async function generateRecordingName(steps: RecordedStep[]): Promise<string> {
	if (steps.length === 0) return 'Empty recording'

	// Extract URL path from first step for context
	let urlPath = ''
	try {
		const url = new URL(steps[0].url)
		urlPath = url.pathname.replace(/^\//, '').replace(/\/$/, '').split('/').slice(0, 3).join('/')
	} catch {
		urlPath = steps[0].url
	}

	// Count action types
	const counts = steps.reduce(
		(acc, step) => {
			const type = step.act.type
			if (type === 'click') acc.clicks++
			else if (type === 'input' || type === 'select') acc.inputs++
			return acc
		},
		{ clicks: 0, inputs: 0 }
	)

	const parts: string[] = []
	if (urlPath) parts.push(urlPath)
	if (counts.clicks > 0) parts.push(`${counts.clicks}次点击`)
	if (counts.inputs > 0) parts.push(`${counts.inputs}次输入`)

	return parts.join(' — ') || `${steps.length}步操作`
}

// ─── Raw event → RecordedStep ──────────────────────────────────────

function rawEventToStep(event: RawRecordingEvent): RecordedStep | null {
	const base = { url: event.url, timestamp: event.timestamp }

	switch (event.type) {
		case 'click':
			return { ...base, el: event.el, act: { type: 'click' } }
		case 'input':
			return {
				...base,
				el: event.el,
				act: { type: 'input', value: String(event.data?.value ?? '') },
			}
		case 'select':
			return {
				...base,
				el: event.el,
				act: { type: 'select', value: String(event.data?.value ?? '') },
			}
		case 'keypress':
			return {
				...base,
				el: event.el,
				act: {
					type: 'keypress',
					key: String(event.data?.key ?? ''),
					modifiers: (event.data?.modifiers as string[] | undefined) ?? [],
				},
			}
		case 'scroll':
			return {
				...base,
				act: {
					type: 'scroll',
					direction: (event.data?.direction as 'up' | 'down') ?? 'down',
					pixels: (event.data?.pixels as number) ?? 0,
				},
			}
		case 'navigate':
			return { ...base, act: { type: 'navigate' } }
		case 'newTab':
			return { ...base, act: { type: 'newTab' } }
		case 'switchTab':
			return { ...base, act: { type: 'switchTab' } }
		case 'closeTab':
			return { ...base, act: { type: 'closeTab' } }
		default:
			return null
	}
}

// ─── Hook ──────────────────────────────────────────────────────────

export interface UseRecordingResult {
	isRecording: boolean
	recordings: Recording[]
	currentSteps: RecordedStep[]
	startRecording: () => Promise<void>
	stopRecording: () => Promise<Recording>
	deleteRecording: (id: string) => Promise<void>
	/** Build a { task, systemInstruction } pair for replaying via useAgent.execute */
	buildReplay: (id: string, userInstruction?: string) => Promise<{ task: string; systemInstruction: string } | null>
}

export function useRecording(): UseRecordingResult {
	const [isRecording, setIsRecording] = useState(false)
	const [recordings, setRecordings] = useState<Recording[]>([])
	const [currentSteps, setCurrentSteps] = useState<RecordedStep[]>([])
	const stepsRef = useRef<RecordedStep[]>([])

	// Load recordings on mount
	useEffect(() => {
		listRecordings().then(setRecordings).catch(console.error)
	}, [])

	// Listen for recording events forwarded from background → sidepanel
	useEffect(() => {
		const listener = (
			message: { type: string; action: string; payload?: unknown },
			_sender: chrome.runtime.MessageSender,
			sendResponse: (response: unknown) => void
		) => {
			if (message.type !== 'RECORDING_CONTROL' || message.action !== 'recording_event') return

			const event = message.payload as RawRecordingEvent
			const step = rawEventToStep(event)
			if (step) {
				stepsRef.current = [...stepsRef.current, step]
				setCurrentSteps([...stepsRef.current])
			}

			sendResponse({ success: true })
		}

		chrome.runtime.onMessage.addListener(listener)
		return () => chrome.runtime.onMessage.removeListener(listener)
	}, [])

	const startRecording = useCallback(async () => {
		stepsRef.current = []
		setCurrentSteps([])

		await chrome.runtime.sendMessage({ type: 'RECORDING_CONTROL', action: 'start' })
		setIsRecording(true)
	}, [])

	const stopRecording = useCallback(async (): Promise<Recording> => {
		await chrome.runtime.sendMessage({ type: 'RECORDING_CONTROL', action: 'stop' })
		setIsRecording(false)

		const steps = stepsRef.current
		stepsRef.current = []
		setCurrentSteps([])

		// Save with pending auto-naming
		const saved = await saveRecording({
			name: 'Naming...',
			steps,
			autoNamingStatus: 'pending',
		})

		// Refresh list immediately
		const updated = await listRecordings()
		setRecordings(updated)

		// Async auto-naming
		generateRecordingName(steps)
			.then(async (name) => {
				await updateRecording(saved.id, { name, autoNamingStatus: 'done' })
				const refreshed = await listRecordings()
				setRecordings(refreshed)
			})
			.catch(console.error)

		return saved
	}, [])

	const deleteRecording = useCallback(async (id: string) => {
		await dbDeleteRecording(id)
		const updated = await listRecordings()
		setRecordings(updated)
	}, [])

	const buildReplay = useCallback(
		async (
			id: string,
			userInstruction?: string
		): Promise<{ task: string; systemInstruction: string } | null> => {
			const rec = recordings.find((r) => r.id === id)
			if (!rec) return null
			return buildReplayTask({ recording: rec, userInstruction })
		},
		[recordings]
	)

	return {
		isRecording,
		recordings,
		currentSteps,
		startRecording,
		stopRecording,
		deleteRecording,
		buildReplay,
	}
}
