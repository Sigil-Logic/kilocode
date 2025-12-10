// kilocode_change - new file: Speech service type definitions

/**
 * Progressive transcription result
 * Emitted during recording with real-time transcription updates
 */
export interface ProgressiveResult {
	chunkId: number
	text: string
	isInterim: boolean
	confidence: number
	totalDuration: number
	sequenceNumber: number
}

/**
 * Configuration for transcription service
 */
export interface TranscriptionServiceConfig {
	apiKey: string
	language?: string
	prompt?: string // Optional context prompt for code identifiers
}
