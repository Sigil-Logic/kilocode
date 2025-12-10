// kilocode_change - new file: Real-time transcription service implementation
import { EventEmitter } from "events"
import { TranscriptionServiceConfig, ProgressiveResult } from "../types"
import { FFmpegCaptureService } from "../FFmpegCaptureService"
import { RealtimeApiClient } from "../clients/RealtimeApiClient"
import { ProviderSettingsManager } from "../../../core/config/ProviderSettingsManager"

/**
 * Real-time transcription service implementation
 *
 * Coordinates FFmpegCaptureService and RealtimeApiClient to provide
 * low-latency streaming transcription via OpenAI Realtime API.
 *
 * Architecture:
 * Microphone → FFmpeg (PCM16) → FFmpegCaptureService → WebSocket → OpenAI Realtime API
 *
 * Key features:
 * - ~100ms latency (vs 2-3s in chunked mode)
 * - PCM16 audio format at 24kHz
 * - WebSocket-based streaming
 * - Automatic session text accumulation
 * - Live paragraph that builds up as you speak
 * - Comprehensive error handling and cleanup
 *
 * Cost: ~$0.06/min (10x more than chunked mode)
 * Quality: Excellent (same Whisper model)
 */
export class RealtimeWhisperService extends EventEmitter {
	private audioCapture: FFmpegCaptureService
	private transcriptionClient: RealtimeApiClient
	private config: TranscriptionServiceConfig

	// Stable vs unstable text
	private completedSegments: string[] = [] // finalized logical segments (ended by VAD)
	private lastCommittedText: string = "" // last transcription from manual commit
	private currentDelta: string = "" // current live delta (new audio since last commit)

	private isActive = false
	private segmentCount = 0
	private recordingStartTime = 0
	private audioDataReceived = false // Track if we've received any audio data

	// Helps ignore late events from previous runs
	private sessionId = 0

	// Manual commit timer for forcing transcription corrections during continuous speech
	private commitTimer: NodeJS.Timeout | null = null

	constructor(config: TranscriptionServiceConfig, providerSettingsManager: ProviderSettingsManager) {
		super()
		this.config = config

		this.audioCapture = new FFmpegCaptureService()
		this.transcriptionClient = new RealtimeApiClient(providerSettingsManager, {
			apiKey: config.apiKey,
			language: config.language,
			prompt: config.prompt,
		})

		this.setupEventHandlers()
	}

	private setupEventHandlers(): void {
		this.connectAudioToClient()
		this.forwardTranscriptionEvents()
		this.handleVadEvents()
		this.handleErrors()
	}

	private connectAudioToClient(): void {
		this.audioCapture.on("audioData", (pcm16Buffer: Buffer) => {
			// Only send audio while the service is active
			if (!this.isActive) return

			// Mark that we've started receiving audio data
			if (!this.audioDataReceived) {
				this.audioDataReceived = true
			}

			this.transcriptionClient.sendAudioChunk(pcm16Buffer)
		})
	}

	private forwardTranscriptionEvents(): void {
		this.transcriptionClient.on("transcriptionDelta", (delta: string) => {
			if (!this.isActive) return

			const trimmedDelta = delta.trim()
			this.currentDelta = (this.currentDelta + " " + trimmedDelta).trim()

			const fullText = this.getFullText()
			const now = Date.now()

			const result: ProgressiveResult = {
				text: fullText,
				chunkId: this.segmentCount,
				isInterim: true,
				confidence: 1.0,
				totalDuration: now - this.recordingStartTime,
				sequenceNumber: this.segmentCount,
			}

			this.emit("progressiveUpdate", result)
		})

		this.transcriptionClient.on("transcription", (text: string) => {
			if (!this.isActive) {
				return
			}

			const trimmed = text.trim()
			if (!trimmed) {
				return
			}

			// console.log(`🎙️ [RealtimeWhisperService] Accumulating text: "${trimmed}"`)
			this.lastCommittedText = (this.lastCommittedText + " " + trimmed).trim()
			this.currentDelta = ""

			const fullText = this.getFullText()
			const now = Date.now()

			// console.log(`🎙️ [RealtimeWhisperService] Full text after accumulation: "${fullText}"`)

			const result: ProgressiveResult = {
				text: fullText,
				chunkId: this.segmentCount,
				isInterim: true,
				confidence: 1.0,
				totalDuration: now - this.recordingStartTime,
				sequenceNumber: this.segmentCount,
			}

			this.emit("progressiveUpdate", result)
		})
	}

	/**
	 * Handle VAD events to finalize logical segments
	 * VAD is the ONLY mechanism for finalization (no time-gap checker)
	 */
	private handleVadEvents(): void {
		this.transcriptionClient.on("speechStopped", () => {
			if (!this.isActive) return
			this.finalizeLogicalSegment()
		})
	}

	private handleErrors(): void {
		this.audioCapture.on("error", (error: Error) => {
			console.error("🎙️ [RealtimeWhisperService] Audio capture error:", error)
			// Handle gracefully - don't bubble up, just recover
			this.handleRecoverableError(error)
		})

		this.transcriptionClient.on("error", (error: Error) => {
			console.error("🎙️ [RealtimeWhisperService] Transcription API error:", error)
			// Handle gracefully - don't bubble up, just recover
			this.handleRecoverableError(error)
		})
	}

	/**
	 * Handle recoverable errors by emitting to UI and cleaning up
	 * This ensures the UI knows recording has stopped
	 */
	private async handleRecoverableError(error: Error): Promise<void> {
		// Emit error to extension host so UI can show stopped state
		this.emit("error", error)

		// If we're still active, clean up
		if (this.isActive) {
			try {
				await this.cleanupOnError()
			} catch (cleanupError) {
				console.error("Failed to cleanup after error:", cleanupError)
			}
		}
	}

	/**
	 * Strip ALL punctuation from text for interim display
	 * Only show clean text until VAD confirms the segment is done
	 */
	private stripPunctuation(text: string): string {
		// Remove ALL sentence-ending punctuation
		return text.replace(/[.!?]+\s*$/g, "").trim()
	}

	/**
	 * Finalize the current logical segment
	 * Called ONLY when VAD detects speech stopped (single source of truth)
	 */
	private finalizeLogicalSegment(): void {
		const currentSegment = this.getCurrentSegmentText()

		if (!currentSegment.trim()) {
			return
		}

		const finalSegment = currentSegment.trim()

		if (finalSegment) {
			this.completedSegments.push(finalSegment)
			this.segmentCount++
		}

		this.lastCommittedText = ""
		this.currentDelta = ""

		const fullText = this.getFullText()
		const now = Date.now()

		const result: ProgressiveResult = {
			text: fullText,
			chunkId: this.segmentCount,
			isInterim: false,
			confidence: 1.0,
			totalDuration: now - this.recordingStartTime,
			sequenceNumber: this.segmentCount,
		}

		this.emit("progressiveUpdate", result)
	}

	/**
	 * Get the current in-progress segment text
	 * Combines last committed transcription + current delta
	 */
	private getCurrentSegmentText(): string {
		const parts: string[] = []

		if (this.lastCommittedText) {
			parts.push(this.lastCommittedText)
		}

		if (this.currentDelta) {
			parts.push(this.currentDelta)
		}

		return parts.join(" ").trim()
	}

	/**
	 * Build the full "paragraph so far":
	 *   finalized logical segments + current in-progress segment (cleaned)
	 *   Applies custom dictionary corrections for proper capitalization
	 */
	private getFullText(): string {
		const parts: string[] = []

		// Completed segments keep their punctuation
		if (this.completedSegments.length > 0) {
			parts.push(...this.completedSegments)
		}

		// Current segment gets punctuation stripped for interim display
		const currentSegment = this.getCurrentSegmentText()
		if (currentSegment) {
			const cleaned = this.stripPunctuation(currentSegment)
			if (cleaned) {
				parts.push(cleaned)
			}
		}

		const text = parts.join(" ")

		// Normalize spacing before punctuation
		return text.replace(/\s+([.,!?;:])/g, "$1")
	}

	async start(): Promise<void> {
		if (this.isActive) {
			throw new Error("Real-time transcription already active")
		}

		// New session - reset ALL state BEFORE starting
		this.sessionId++
		this.isActive = true // Set BEFORE audio starts to avoid dropping first frames
		this.recordingStartTime = Date.now()
		this.audioDataReceived = false // Reset audio data flag
		this.segmentCount = 0
		this.completedSegments = []
		this.lastCommittedText = ""
		this.currentDelta = ""

		try {
			await this.connectClient()
			await this.startCapture()
		} catch (error) {
			console.error("Failed to start realtime transcription service:", error)
			await this.cleanupOnError()
			throw error
		}
	}

	updatePrompt(prompt: string): void {
		this.transcriptionClient.updateTranscriptionPrompt(prompt)
	}

	private async connectClient(): Promise<void> {
		await this.transcriptionClient.connect()
	}

	private async startCapture(): Promise<void> {
		await this.audioCapture.start()
	}

	/**
	 * Start periodic commit scheduler to force transcription corrections during continuous speech
	 * Manual commits provide accuracy updates but do NOT finalize segments (only VAD does)
	 */
	private startCommitScheduler(): void {
		const config = this.transcriptionClient.getConfig()

		// Only start if commitIntervalMs is configured and > 0
		if (!config.commitIntervalMs || config.commitIntervalMs <= 0) {
			console.log("🎙️ [RealtimeWhisperService] Manual commits disabled (commitIntervalMs = 0)")
			return
		}

		this.commitTimer = setInterval(() => {
			// Only commit if service is active and connected
			if (!this.isActive || !this.transcriptionClient.isConnected()) {
				return
			}

			console.log("🎙️ [RealtimeWhisperService] Triggering periodic commit for accuracy correction...")
			// sendInputBufferCommit will check if there's enough audio internally
			this.transcriptionClient.sendInputBufferCommit()
		}, config.commitIntervalMs)
	}

	/**
	 * Stop the commit scheduler
	 */
	private stopCommitScheduler(): void {
		if (this.commitTimer) {
			clearInterval(this.commitTimer)
			this.commitTimer = null
		}
	}

	async stop(): Promise<string> {
		if (!this.isActive) {
			// If we somehow stopped earlier, just return what we have
			const existingText = this.getFinalText()
			return existingText
		}

		this.isActive = false // Prevent new audio + late deltas
		const currentSession = this.sessionId

		// Stop commit timer immediately
		this.stopCommitScheduler()

		try {
			await this.stopCapture()

			// Send final commit to flush remaining audio (if any)
			// Note: sendInputBufferCommit will check if there's enough audio internally
			if (this.transcriptionClient.isConnected()) {
				console.log("🎙️ [RealtimeWhisperService] Attempting final commit...")
				this.transcriptionClient.sendInputBufferCommit()
				// Don't worry if it skips - it means buffer was already empty
			}

			// Wait for any pending transcriptions to arrive
			console.log("🎙️ [RealtimeWhisperService] Waiting for pending transcriptions (1s)...")
			await new Promise((resolve) => setTimeout(resolve, 1000))

			console.log(`🎙️ [RealtimeWhisperService] After wait period:`)
			console.log(`   - completedSegments: ${this.completedSegments.length} segments`)
			console.log(`   - lastCommittedText: "${this.lastCommittedText}"`)
			console.log(`   - currentDelta: "${this.currentDelta}"`)

			// Finalize any remaining segment
			const currentSegment = this.getCurrentSegmentText()
			if (currentSegment) {
				// console.log(`🎙️ [RealtimeWhisperService] Finalizing remaining segment: "${currentSegment}"`)
				this.finalizeLogicalSegment()
			}

			const finalText = this.getFinalText()
			// console.log("🎙️ [RealtimeWhisperService] Final text to return:", finalText)

			await this.disconnectClient()

			// Only reset if this is still the latest session
			if (this.sessionId === currentSession) {
				this.resetSession()
			}

			return finalText
		} catch (error) {
			console.error("🎙️ [RealtimeWhisperService] Error during stop:", error)

			await this.disconnectClient()
			const finalText = this.getFinalText()

			if (this.sessionId === currentSession) {
				this.resetSession()
			}

			return finalText
		}
	}

	private async stopCapture(): Promise<void> {
		try {
			await this.audioCapture.stop()
		} catch (error) {
			console.error("🎙️ [RealtimeWhisperService] Error stopping audio capture:", error)
		}
	}

	private async disconnectClient(): Promise<void> {
		try {
			await this.transcriptionClient.disconnect()
		} catch (error) {
			console.error("🎙️ [RealtimeWhisperService] Error disconnecting client:", error)
		}
	}

	private getFinalText(): string {
		const text = this.getFullText()
		// console.log(`🎙️ [RealtimeWhisperService] getFinalText() called, returning: "${text}"`)
		return text
	}

	private resetSession(): void {
		this.completedSegments = []
		this.lastCommittedText = ""
		this.currentDelta = ""
		this.audioDataReceived = false
		this.segmentCount = 0
		this.recordingStartTime = 0
	}

	private async cleanupOnError(): Promise<void> {
		this.isActive = false
		this.stopCommitScheduler()

		// Force kill FFmpeg and disconnect - use Promise.allSettled to ensure both run
		const cleanupResults = await Promise.allSettled([
			this.audioCapture.stop(),
			this.transcriptionClient.disconnect(),
		])

		// Log cleanup results for debugging
		cleanupResults.forEach((result, index) => {
			const name = index === 0 ? "audioCapture" : "transcriptionClient"
			if (result.status === "rejected") {
				console.error(`🎙️ [RealtimeWhisperService] Failed to cleanup ${name}:`, result.reason)
			} else {
				console.log(`🎙️ [RealtimeWhisperService] ${name} cleaned up successfully`)
			}
		})

		this.resetSession()
	}

	isRecording(): boolean {
		return this.isActive
	}

	override on(event: "progressiveUpdate", listener: (result: ProgressiveResult) => void): this
	override on(event: "error", listener: (error: Error) => void): this
	override on(event: string, listener: (...args: any[]) => void): this {
		return super.on(event, listener)
	}

	override off(event: "progressiveUpdate" | "error", listener: (...args: any[]) => void): this {
		return super.off(event, listener)
	}

	async dispose(): Promise<void> {
		if (this.isActive) {
			await this.stop()
		}
		await this.disconnectClient()
		this.resetSession()
	}
}
