/**
 * IndexedDB persistence for recordings.
 * Uses a separate DB (`page-agent-recordings`) to avoid version conflicts with db.ts.
 */

import { type DBSchema, type IDBPDatabase, openDB } from 'idb'
import type { Recording } from './recording-types'

const DB_NAME = 'page-agent-recordings'
const DB_VERSION = 1

interface RecordingsDB extends DBSchema {
	recordings: {
		key: string
		value: Recording
		indexes: { 'by-created': number }
	}
}

let dbPromise: Promise<IDBPDatabase<RecordingsDB>> | null = null

function getDB(): Promise<IDBPDatabase<RecordingsDB>> {
	if (!dbPromise) {
		dbPromise = openDB<RecordingsDB>(DB_NAME, DB_VERSION, {
			upgrade(db) {
				const store = db.createObjectStore('recordings', { keyPath: 'id' })
				store.createIndex('by-created', 'createdAt')
			},
		})
	}
	return dbPromise
}

export async function saveRecording(
	recording: Omit<Recording, 'id' | 'createdAt'>
): Promise<Recording> {
	const db = await getDB()
	const record: Recording = {
		...recording,
		id: crypto.randomUUID(),
		createdAt: Date.now(),
	}
	await db.put('recordings', record)
	return record
}

/** List recordings, newest first */
export async function listRecordings(): Promise<Recording[]> {
	const db = await getDB()
	const all = await db.getAllFromIndex('recordings', 'by-created')
	return all.reverse()
}

export async function getRecording(id: string): Promise<Recording | undefined> {
	const db = await getDB()
	return db.get('recordings', id)
}

export async function updateRecording(id: string, updates: Partial<Recording>): Promise<void> {
	const db = await getDB()
	const existing = await db.get('recordings', id)
	if (!existing) return
	await db.put('recordings', { ...existing, ...updates, id })
}

export async function deleteRecording(id: string): Promise<void> {
	const db = await getDB()
	await db.delete('recordings', id)
}

export async function clearRecordings(): Promise<void> {
	const db = await getDB()
	await db.clear('recordings')
}
