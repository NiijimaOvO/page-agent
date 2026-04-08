import { Circle, History, Send, Settings, Square, StopCircle, Trash2, Play } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { ConfigPanel } from '@/components/ConfigPanel'
import { HistoryDetail } from '@/components/HistoryDetail'
import { HistoryList } from '@/components/HistoryList'
import { ActivityCard, EventCard } from '@/components/cards'
import { EmptyState, Logo, MotionOverlay, StatusDot } from '@/components/misc'
import { Button } from '@/components/ui/button'
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupTextarea,
} from '@/components/ui/input-group'
import { saveSession } from '@/lib/db'
import type { Recording } from '@/lib/recording-types'

import { useAgent } from '../../agent/useAgent'
import { useRecording } from '../../agent/useRecording'

type View =
	| { name: 'chat' }
	| { name: 'config' }
	| { name: 'history' }
	| { name: 'history-detail'; sessionId: string }
	| { name: 'recordings' }

// ─── Recordings View ──────────────────────────────────────────────

interface RecordingsViewProps {
	isRecording: boolean
	currentStepCount: number
	recordings: Recording[]
	onStartRecording: () => void
	onStopRecording: () => void
	onDeleteRecording: (id: string) => void
	onReplay: (id: string) => void
	onBack: () => void
}

function RecordingsView({
	isRecording,
	currentStepCount,
	recordings,
	onStartRecording,
	onStopRecording,
	onDeleteRecording,
	onReplay,
	onBack,
}: RecordingsViewProps) {
	return (
		<div className="flex flex-col h-screen bg-background">
			{/* Header */}
			<header className="flex items-center justify-between border-b px-3 py-2">
				<div className="flex items-center gap-2">
					<button
						onClick={onBack}
						className="text-xs text-muted-foreground hover:text-foreground cursor-pointer"
					>
						←
					</button>
					<span className="text-sm font-medium">录制 & 回放</span>
				</div>
			</header>

			{/* Recording controls */}
			<div className="border-b px-3 py-3 space-y-2">
				{isRecording ? (
					<div className="flex items-center justify-between">
						<div className="flex items-center gap-2">
							<span className="size-2 rounded-full bg-red-500 animate-pulse" />
							<span className="text-xs text-red-500 font-medium">
								录制中… 已录 {currentStepCount} 步
							</span>
						</div>
						<Button
							size="sm"
							variant="destructive"
							onClick={onStopRecording}
							className="h-7 text-xs cursor-pointer"
						>
							<StopCircle className="size-3 mr-1" />
							停止
						</Button>
					</div>
				) : (
					<Button
						size="sm"
						variant="default"
						onClick={onStartRecording}
						className="w-full h-8 text-xs cursor-pointer"
					>
						<Circle className="size-3 mr-1" />
						开始录制
					</Button>
				)}
			</div>

			{/* Recordings list */}
			<div className="flex-1 overflow-y-auto p-3 space-y-2">
				{recordings.length === 0 ? (
					<div className="text-center text-xs text-muted-foreground py-8">
						还没有录制。点击「开始录制」录制你的第一个操作流程。
					</div>
				) : (
					recordings.map((rec) => (
						<div
							key={rec.id}
							className="border rounded-lg p-2.5 space-y-1.5 bg-card"
						>
							<div className="flex items-start justify-between gap-2">
								<div className="min-w-0">
									<div className="text-xs font-medium truncate flex items-center gap-1">
										{rec.autoNamingStatus === 'pending' && (
											<span className="size-1.5 rounded-full bg-yellow-400 inline-block" />
										)}
										{rec.name}
									</div>
									{rec.description && (
										<div className="text-[10px] text-muted-foreground truncate">
											{rec.description}
										</div>
									)}
								</div>
							</div>
							<div className="flex items-center justify-between">
								<span className="text-[10px] text-muted-foreground">
									{rec.steps.length} 步 ·{' '}
									{new Date(rec.createdAt).toLocaleDateString('zh-CN', {
										month: 'short',
										day: 'numeric',
									})}
								</span>
								<div className="flex gap-1">
									<Button
										size="icon-sm"
										variant="ghost"
										className="size-6 cursor-pointer"
										onClick={() => onReplay(rec.id)}
										title="回放"
									>
										<Play className="size-3" />
									</Button>
									<Button
										size="icon-sm"
										variant="ghost"
										className="size-6 cursor-pointer text-destructive hover:text-destructive"
										onClick={() => onDeleteRecording(rec.id)}
										title="删除"
									>
										<Trash2 className="size-3" />
									</Button>
								</div>
							</div>
						</div>
					))
				)}
			</div>
		</div>
	)
}

// ─── Mention Suggestions ──────────────────────────────────────────

interface MentionSuggestionsProps {
	recordings: Recording[]
	query: string
	onSelect: (recording: Recording) => void
}

function MentionSuggestions({ recordings, query, onSelect }: MentionSuggestionsProps) {
	const filtered = recordings.filter((r) =>
		r.name.toLowerCase().includes(query.toLowerCase())
	)
	if (filtered.length === 0) return null

	return (
		<div className="absolute bottom-full left-0 right-0 mb-1 bg-popover border rounded-lg shadow-md overflow-hidden z-50 max-h-40 overflow-y-auto">
			{filtered.map((rec) => (
				<button
					key={rec.id}
					className="w-full text-left px-3 py-2 text-xs hover:bg-accent cursor-pointer flex items-center justify-between"
					onMouseDown={(e) => {
						e.preventDefault() // prevent textarea blur
						onSelect(rec)
					}}
				>
					<span className="font-medium truncate">{rec.name}</span>
					<span className="text-muted-foreground ml-2 shrink-0">{rec.steps.length} 步</span>
				</button>
			))}
		</div>
	)
}

// ─── Parse @ mentions from input ──────────────────────────────────

function parseMention(
	input: string,
	recordings: Recording[]
): { recording: Recording; instruction: string } | null {
	if (!input.startsWith('@')) return null
	const rest = input.slice(1)
	// Find the longest matching recording name
	const sorted = [...recordings].sort((a, b) => b.name.length - a.name.length)
	for (const rec of sorted) {
		if (rest.startsWith(rec.name)) {
			const instruction = rest.slice(rec.name.length).trim()
			return { recording: rec, instruction }
		}
	}
	return null
}

// ─── Main App ─────────────────────────────────────────────────────

export default function App() {
	const [view, setView] = useState<View>({ name: 'chat' })
	const [inputValue, setInputValue] = useState('')
	const [mentionQuery, setMentionQuery] = useState<string | null>(null) // null = no popup
	const historyRef = useRef<HTMLDivElement>(null)
	const textareaRef = useRef<HTMLTextAreaElement>(null)

	const { status, history, activity, currentTask, config, execute, stop, configure } = useAgent()
	const {
		isRecording,
		recordings,
		currentSteps,
		startRecording,
		stopRecording,
		deleteRecording,
		buildReplay,
	} = useRecording()

	// Persist session when task finishes
	const prevStatusRef = useRef(status)
	useEffect(() => {
		const prev = prevStatusRef.current
		prevStatusRef.current = status

		if (
			prev === 'running' &&
			(status === 'completed' || status === 'error') &&
			history.length > 0 &&
			currentTask
		) {
			saveSession({ task: currentTask, history, status }).catch((err) =>
				console.error('[SidePanel] Failed to save session:', err)
			)
		}
	}, [status, history, currentTask])

	// Auto-scroll to bottom on new events
	useEffect(() => {
		if (historyRef.current) {
			historyRef.current.scrollTop = historyRef.current.scrollHeight
		}
	}, [history, activity])

	// Detect @ mentions in input
	const handleInputChange = useCallback((value: string) => {
		setInputValue(value)

		// Check if cursor is after a @ that isn't followed by a space
		const atIdx = value.lastIndexOf('@')
		if (atIdx !== -1 && !value.slice(atIdx).includes(' ')) {
			setMentionQuery(value.slice(atIdx + 1))
		} else {
			setMentionQuery(null)
		}
	}, [])

	const handleMentionSelect = useCallback((recording: Recording) => {
		setInputValue(`@${recording.name} `)
		setMentionQuery(null)
		textareaRef.current?.focus()
	}, [])

	const runTask = useCallback(
		async (task: string) => {
			const normalizedTask = task.trim()
			if (!normalizedTask || status === 'running') return

			setInputValue('')
			setMentionQuery(null)
			setView({ name: 'chat' })

			// Check for @mention — replay mode
			const mention = parseMention(normalizedTask, recordings)
			if (mention) {
				const replay = await buildReplay(
					mention.recording.id,
					mention.instruction || undefined
				)
				if (replay && config) {
					// Temporarily inject systemInstruction via configure, then execute
					await configure({ ...config, systemInstruction: replay.systemInstruction })
					execute(replay.task).catch((error) => {
						console.error('[SidePanel] Replay failed:', error)
					})
					// Restore config without systemInstruction after a tick
					setTimeout(() => {
						configure({ ...config, systemInstruction: undefined })
					}, 100)
				}
				return
			}

			execute(normalizedTask).catch((error) => {
				console.error('[SidePanel] Failed to execute task:', error)
			})
		},
		[execute, status, recordings, buildReplay, config, configure]
	)

	const handleSubmit = useCallback(
		(e?: React.SyntheticEvent) => {
			e?.preventDefault()
			runTask(inputValue)
		},
		[inputValue, runTask]
	)

	const handleStop = useCallback(() => {
		stop()
	}, [stop])

	const handleKeyDown = (e: React.KeyboardEvent) => {
		if (e.key === 'Escape' && mentionQuery !== null) {
			setMentionQuery(null)
			return
		}
		if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
			e.preventDefault()
			handleSubmit()
		}
	}

	const handleReplayFromList = useCallback(
		(id: string) => {
			const rec = recordings.find((r) => r.id === id)
			if (rec) {
				setInputValue(`@${rec.name} `)
				setView({ name: 'chat' })
				textareaRef.current?.focus()
			}
		},
		[recordings]
	)

	// --- View routing ---

	if (view.name === 'config') {
		return (
			<ConfigPanel
				config={config}
				onSave={async (newConfig) => {
					await configure(newConfig)
					setView({ name: 'chat' })
				}}
				onClose={() => setView({ name: 'chat' })}
			/>
		)
	}

	if (view.name === 'history') {
		return (
			<HistoryList
				onSelect={(id) => setView({ name: 'history-detail', sessionId: id })}
				onBack={() => setView({ name: 'chat' })}
				onRerun={runTask}
			/>
		)
	}

	if (view.name === 'history-detail') {
		return (
			<HistoryDetail
				sessionId={view.sessionId}
				onBack={() => setView({ name: 'history' })}
				onRerun={runTask}
			/>
		)
	}

	if (view.name === 'recordings') {
		return (
			<RecordingsView
				isRecording={isRecording}
				currentStepCount={currentSteps.length}
				recordings={recordings}
				onStartRecording={startRecording}
				onStopRecording={async () => {
					await stopRecording()
				}}
				onDeleteRecording={deleteRecording}
				onReplay={handleReplayFromList}
				onBack={() => setView({ name: 'chat' })}
			/>
		)
	}

	// --- Chat view ---

	const isRunning = status === 'running'
	const showEmptyState = !currentTask && history.length === 0 && !isRunning

	return (
		<div className="relative flex flex-col h-screen bg-background">
			<MotionOverlay active={isRunning} />
			{/* Header */}
			<header className="flex items-center justify-between border-b px-3 py-2">
				<div className="flex items-center gap-2">
					<Logo className="size-5" />
					<span className="text-sm font-medium">Page Agent Ext</span>
				</div>
				<div className="flex items-center gap-1">
					<StatusDot status={status} />
					{/* Recording indicator in header */}
					{isRecording && (
						<span className="size-2 rounded-full bg-red-500 animate-pulse" />
					)}
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={() => setView({ name: 'recordings' })}
						className="cursor-pointer"
						title="录制 & 回放"
					>
						<Circle className="size-3.5" />
					</Button>
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={() => setView({ name: 'history' })}
						className="cursor-pointer"
					>
						<History className="size-3.5" />
					</Button>
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={() => setView({ name: 'config' })}
						className="cursor-pointer"
					>
						<Settings className="size-3.5" />
					</Button>
				</div>
			</header>

			{/* Content */}
			<main className="flex-1 overflow-hidden flex flex-col">
				{/* Current task */}
				{currentTask && (
					<div className="border-b px-3 py-2 bg-muted/30">
						<div className="text-[10px] text-muted-foreground uppercase tracking-wide">Task</div>
						<div className="text-xs font-medium truncate" title={currentTask}>
							{currentTask}
						</div>
					</div>
				)}

				{/* History */}
				<div ref={historyRef} className="flex-1 overflow-y-auto p-3 space-y-2">
					{showEmptyState && <EmptyState />}

					{history.map((event, index) => (
						// eslint-disable-next-line react-x/no-array-index-key
						<EventCard key={index} event={event} />
					))}

					{/* Activity indicator at bottom */}
					{activity && <ActivityCard activity={activity} />}
				</div>
			</main>

			{/* Input */}
			<footer className="border-t p-3">
				<div className="relative">
					{/* @ mention suggestions */}
					{mentionQuery !== null && recordings.length > 0 && (
						<MentionSuggestions
							recordings={recordings}
							query={mentionQuery}
							onSelect={handleMentionSelect}
						/>
					)}
					<InputGroup className="rounded-lg">
						<InputGroupTextarea
							ref={textareaRef}
							placeholder="Describe your task... (@ to use a recording)"
							value={inputValue}
							onChange={(e) => handleInputChange(e.target.value)}
							onKeyDown={handleKeyDown}
							disabled={isRunning}
							className="text-xs pr-12 min-h-10"
						/>
						<InputGroupAddon align="inline-end" className="absolute bottom-0 right-0">
							{isRunning ? (
								<InputGroupButton
									size="icon-sm"
									variant="destructive"
									onClick={handleStop}
									className="size-7"
								>
									<Square className="size-3" />
								</InputGroupButton>
							) : (
								<InputGroupButton
									size="icon-sm"
									variant="default"
									onClick={() => handleSubmit()}
									disabled={!inputValue.trim()}
									className="size-7 cursor-pointer"
								>
									<Send className="size-3" />
								</InputGroupButton>
							)}
						</InputGroupAddon>
					</InputGroup>
				</div>
			</footer>
		</div>
	)
}
