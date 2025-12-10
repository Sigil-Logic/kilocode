import { EventEmitter } from "events"
import WebSocket from "ws"
import { ProviderSettingsManager } from "../../../core/config/ProviderSettingsManager"
import { getOpenAiApiKey, getOpenAiBaseUrl } from "../utils/getOpenAiCredentials"

/**
 * Configuration for realtime transcription
 */
export interface RealtimeTranscriptionConfig {
	apiKey?: string
	baseURL?: string
	language?: string
	vadThreshold?: number
	vadSilenceDurationMs?: number
	maxReconnectAttempts?: number
	reconnectDelayMs?: number
	/**
	 * Interval in milliseconds to force audio buffer commits for faster transcription.
	 * Set to 0 to disable manual commits (rely on VAD only).
	 * Recommended: 1000-2000ms for balance between latency and accuracy.
	 * Lower values = faster updates but may split words/phrases unnaturally.
	 */
	commitIntervalMs?: number
	/**
	 * Optional prompt to provide context for transcription
	 * Helps Whisper recognize technical terms, function names, etc.
	 * Max length: ~224 tokens (~150-200 words)
	 */
	prompt?: string
}

/**
 * OpenAI Realtime API session event types
 */
interface RealtimeSessionUpdateEvent {
	type: "session.update"
	session: {
		turn_detection: {
			type: "server_vad"
			threshold: number
			silence_duration_ms: number
		}
		input_audio_format: "pcm16"
		input_audio_transcription: {
			model: string
			language?: string
			prompt?: string
		}
	}
}

interface RealtimeAudioAppendEvent {
	type: "input_audio_buffer.append"
	audio: string
}

interface RealtimeAudioTranscriptDeltaEvent {
	type: "response.audio_transcript.delta"
	delta: string
	response_id: string
	item_id: string
	output_index: number
	content_index: number
}

interface RealtimeTranscriptionDeltaEvent {
	type: "conversation.item.input_audio_transcription.delta"
	delta: string
	item_id: string
}

interface RealtimeTranscriptionCompletedEvent {
	type: "conversation.item.input_audio_transcription.completed"
	transcript: string
	item_id: string
}

interface RealtimeTranscriptionFailedEvent {
	type: "conversation.item.input_audio_transcription.failed"
	error: {
		type: string
		code?: string
		message: string
	}
}

interface RealtimeErrorEvent {
	type: "error"
	error: {
		type: string
		code?: string
		message: string
	}
}

type RealtimeServerEvent =
	| RealtimeAudioTranscriptDeltaEvent
	| RealtimeTranscriptionDeltaEvent
	| RealtimeTranscriptionCompletedEvent
	| RealtimeTranscriptionFailedEvent
	| RealtimeErrorEvent
	| { type: string; [key: string]: unknown }

/**
 * WebSocket client for OpenAI Realtime API transcription
 * Handles connection, session configuration, and real-time audio streaming for transcription-only use
 *
 * Events:
 * - 'transcriptionDelta': Emitted for live partial transcription updates (text: string)
 * - 'transcription': Emitted when a transcription segment is completed (text: string)
 * - 'speechStopped': Emitted when VAD detects end of speech (no data)
 * - 'error': Emitted when an error occurs (error: Error)
 * - 'connected': Emitted when WebSocket connection is established
 * - 'disconnected': Emitted when WebSocket connection is closed
 * - 'reconnecting': Emitted when attempting to reconnect (attempt: number)
 */
export class RealtimeApiClient extends EventEmitter {
	private ws: WebSocket | null = null
	private config: Required<Omit<RealtimeTranscriptionConfig, "prompt">> & { prompt?: string }
	private providerSettingsManager: ProviderSettingsManager
	private reconnectAttempts = 0
	private reconnectTimeout: NodeJS.Timeout | null = null
	private isConnecting = false
	private isClosing = false
	private sessionConfigured = false
	private pendingAudioChunks: string[] = []
	private audioChunksSent: number = 0
	private currentPrompt: string = ""

	// Default configuration values
	// VAD settings based on research and field testing:
	// - 1000ms silence threshold allows natural thinking pauses without cutting mid-sentence
	// - Research shows 600-900ms is optimal; 1000ms provides extra buffer for natural speech
	// - Practitioners recommend not going below 500ms for real usage
	// - Delta events arrive DURING speech (live updates)
	// - Completed events arrive AFTER silence (segment finalized)
	// - Manual commits force transcription corrections during continuous speech (but don't finalize)
	private static readonly DEFAULT_CONFIG: Required<
		Omit<RealtimeTranscriptionConfig, "apiKey" | "baseURL" | "prompt">
	> = {
		language: "en",
		vadThreshold: 0.05, // Sensitive - detects speech quickly
		vadSilenceDurationMs: 1000, // 1000ms pause = segment complete (allows natural thinking pauses)
		commitIntervalMs: 3000, // Force commit every 3s for accuracy corrections (not finalization)
		maxReconnectAttempts: 3,
		reconnectDelayMs: 2000,
	}

	constructor(providerSettingsManager: ProviderSettingsManager, config?: RealtimeTranscriptionConfig) {
		super()
		this.providerSettingsManager = providerSettingsManager

		// Merge config with defaults
		this.config = {
			...RealtimeApiClient.DEFAULT_CONFIG,
			apiKey: config?.apiKey || "",
			baseURL: config?.baseURL || "wss://api.openai.com/v1/realtime",
			...config,
		}

		// Track current prompt for dynamic updates
		this.currentPrompt = config?.prompt || ""
	}

	/**
	 * Connect to OpenAI Realtime API WebSocket
	 * Automatically configures session for transcription-only mode
	 */
	async connect(): Promise<void> {
		if (this.isConnecting) {
			throw new Error("Connection already in progress")
		}

		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			return
		}

		this.isConnecting = true
		this.isClosing = false

		try {
			// Get API key if not provided in config
			if (!this.config.apiKey) {
				const apiKey = await getOpenAiApiKey(this.providerSettingsManager)
				if (!apiKey) {
					throw new Error(
						"OpenAI API key not configured. Please add an OpenAI or OpenAI-native provider in your settings.",
					)
				}
				this.config.apiKey = apiKey
			}

			// Get base URL if not provided in config
			if (this.config.baseURL === "wss://api.openai.com/v1/realtime") {
				const baseUrl = await getOpenAiBaseUrl(this.providerSettingsManager)
				if (baseUrl && baseUrl !== "https://api.openai.com/v1") {
					// Convert HTTP(S) base URL to WebSocket URL
					// Remove trailing /v1 if present to avoid duplication
					const cleanBaseUrl = baseUrl.replace(/\/v1\/?$/, "")
					const wsBaseUrl = cleanBaseUrl.replace(/^https?:/, "wss:")
					this.config.baseURL = `${wsBaseUrl}/v1/realtime`
				}
			}

			// Construct WebSocket URL with model parameter
			// Note: Use the model name without date suffix
			const wsUrl = `${this.config.baseURL}?model=gpt-4o-realtime-preview`

			// Create WebSocket connection
			this.ws = new WebSocket(wsUrl, {
				headers: {
					Authorization: `Bearer ${this.config.apiKey}`,
					"OpenAI-Beta": "realtime=v1",
				},
			})

			this.setupWebSocketHandlers()

			// Wait for connection to open
			await new Promise<void>((resolve, reject) => {
				const timeout = setTimeout(() => {
					reject(new Error("WebSocket connection timeout"))
				}, 10000)

				const onOpen = () => {
					clearTimeout(timeout)
					this.ws!.off("open", onOpen)
					this.ws!.off("error", onError)
					resolve()
				}

				const onError = (error: Error) => {
					clearTimeout(timeout)
					this.ws!.off("open", onOpen)
					this.ws!.off("error", onError)
					reject(new Error(`WebSocket connection failed: ${error.message}`))
				}

				this.ws!.once("open", onOpen)
				this.ws!.once("error", onError)
			})

			this.isConnecting = false
			this.reconnectAttempts = 0
			this.emit("connected")
		} catch (error) {
			this.isConnecting = false
			this.ws = null
			throw error
		}
	}

	/**
	 * Setup WebSocket event handlers
	 */
	private setupWebSocketHandlers(): void {
		if (!this.ws) return

		this.ws.on("open", () => {
			this.configureSession()
		})

		this.ws.on("message", (data: Buffer | string) => {
			this.handleServerMessage(data)
		})

		this.ws.on("error", (error: Error) => {
			this.emit("error", new Error(`WebSocket error: ${error.message}`))
		})

		this.ws.on("close", (code: number, reason: Buffer) => {
			this.sessionConfigured = false
			this.pendingAudioChunks = []
			this.emit("disconnected", { code, reason: reason.toString() })

			// Attempt reconnection if not intentionally closed
			if (!this.isClosing && this.reconnectAttempts < this.config.maxReconnectAttempts) {
				this.scheduleReconnect()
			}
		})
	}

	/**
	 * Configure session for transcription-only mode (no TTS)
	 *
	 * VAD is ENABLED with aggressive settings to get delta events while speaking
	 * and completed events after brief pauses.
	 */
	private configureSession(): void {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return

		const sessionUpdate: RealtimeSessionUpdateEvent = {
			type: "session.update",
			session: {
				// ENABLE VAD - required for transcription events
				// Delta events arrive DURING speech, completed events after silence
				turn_detection: {
					type: "server_vad",
					threshold: this.config.vadThreshold,
					silence_duration_ms: this.config.vadSilenceDurationMs,
				},
				input_audio_format: "pcm16",
				input_audio_transcription: {
					model: "whisper-1",
					language: this.config.language,
					prompt: this.currentPrompt,
				},
			},
		}

		this.ws.send(JSON.stringify(sessionUpdate))
		this.sessionConfigured = true

		// Send any pending audio chunks
		this.flushPendingAudioChunks()
	}

	/**
	 * Update the transcription prompt dynamically during an active session
	 * This allows updating code glossary as user navigates to different files
	 * WITHOUT reconnecting or interrupting audio capture
	 *
	 * Note: Only affects FUTURE audio transcription, not past audio
	 */
	updateTranscriptionPrompt(prompt: string): void {
		// If unchanged, skip update (optimization)
		if (prompt === this.currentPrompt) {
			return
		}

		this.currentPrompt = prompt

		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
			return
		}

		if (!this.sessionConfigured) {
			return
		}

		// Send session update with ALL required fields (OpenAI requires model)
		const promptUpdate = {
			type: "session.update",
			session: {
				input_audio_transcription: {
					model: "whisper-1",
					language: this.config.language,
					prompt: this.currentPrompt,
				},
			},
		}

		console.log(`🎙️ [RealtimeApiClient] Updating transcription prompt dynamically (${prompt.length} chars)`)

		this.ws.send(JSON.stringify(promptUpdate))
	}

	/**
	 * Handle incoming server messages
	 */
	private handleServerMessage(data: string | Buffer): void {
		try {
			const messageText = typeof data === "string" ? data : data.toString()
			const message = JSON.parse(messageText) as RealtimeServerEvent

			switch (message.type) {
				case "conversation.item.input_audio_transcription.delta":
					// Live word-by-word transcription updates
					if ("delta" in message && message.delta) {
						const deltaText = String(message.delta)
						console.log(`🎙️ [RealtimeApiClient] Delta text: "${deltaText}"`)
						this.emit("transcriptionDelta", deltaText)
					}
					break

				case "conversation.item.input_audio_transcription.completed":
					// Segment completed
					if ("transcript" in message && message.transcript) {
						const transcriptText = String(message.transcript)
						console.log(`🎙️ [RealtimeApiClient] Completed text: "${transcriptText}"`)
						this.emit("transcription", transcriptText)
					}
					break

				case "conversation.item.input_audio_transcription.failed": {
					const errorMsg =
						typeof message.error === "object" && message.error !== null && "message" in message.error
							? String(message.error.message)
							: "Unknown error"
					console.error("🎙️ [RealtimeApiClient] Transcription failed:", errorMsg)
					this.emit("error", new Error(`Transcription failed: ${errorMsg}`))
					break
				}

				case "error": {
					const errorMsg =
						typeof message.error === "object" && message.error !== null && "message" in message.error
							? String(message.error.message)
							: "Unknown error"

					// Ignore "buffer too small" errors - these are expected when we try to commit
					// but there isn't enough audio yet. Not a real problem.
					if (errorMsg.includes("buffer too small") || errorMsg.includes("buffer only has 0.00ms")) {
						console.log("🎙️ [RealtimeApiClient] Skipped commit - buffer too small (expected, not an error)")
						break
					}

					console.error("🎙️ [RealtimeApiClient] API error:", errorMsg)
					this.emit("error", new Error(`Realtime API error: ${errorMsg}`))
					break
				}

				case "input_audio_buffer.speech_started":
					console.log("🎙️ [RealtimeApiClient] Speech started (VAD detected)")
					break

				case "input_audio_buffer.speech_stopped":
					console.log("🎙️ [RealtimeApiClient] Speech stopped (VAD detected)")
					this.emit("speechStopped") // Signal logical segment boundary
					break

				// Silently ignore other event types (session.created, session.updated, etc.)
				default:
					break
			}
		} catch (error) {
			console.error("🎙️ [RealtimeApiClient] Failed to parse server message:", error)
			this.emit("error", new Error(`Failed to parse server message: ${error}`))
		}
	}

	/**
	 * Send manual commit to force transcription of buffered audio
	 * This allows getting transcription updates even while user is still speaking,
	 * without waiting for VAD silence detection.
	 *
	 * Use case: Call periodically (e.g., every 1-2 seconds) to get interim results
	 * during long continuous speech.
	 */
	sendInputBufferCommit(): void {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
			console.log("🎙️ [RealtimeApiClient] Cannot commit - not connected")
			return
		}

		if (!this.sessionConfigured) {
			console.log("🎙️ [RealtimeApiClient] Cannot commit - session not configured")
			return
		}

		const commitEvent = { type: "input_audio_buffer.commit", event_id: `commit_${Date.now()}` }

		try {
			this.ws.send(JSON.stringify(commitEvent))

			console.log("🎙️ [RealtimeApiClient] Sent manual commit to force transcription")
		} catch (error) {
			console.error("🎙️ [RealtimeApiClient] Failed to send commit:", error)
			this.emit("error", new Error(`Failed to send commit: ${error}`))
		}
	}

	/**
	 * Send PCM16 audio chunk to the API
	 * @param pcm16Buffer Raw PCM16 audio data (16-bit, 24kHz, mono)
	 */
	sendAudioChunk(pcm16Buffer: Buffer): void {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
			// Queue audio chunk if not connected yet
			const base64Audio = pcm16Buffer.toString("base64")
			this.pendingAudioChunks.push(base64Audio)
			console.log(
				`🎙️ [RealtimeApiClient] Queued audio chunk (not connected) - Queue size: ${this.pendingAudioChunks.length}`,
			)
			return
		}

		if (!this.sessionConfigured) {
			// Queue audio chunk if session not configured yet
			const base64Audio = pcm16Buffer.toString("base64")
			this.pendingAudioChunks.push(base64Audio)
			console.log(
				`🎙️ [RealtimeApiClient] Queued audio chunk (session not configured) - Queue size: ${this.pendingAudioChunks.length}`,
			)
			return
		}

		const base64Audio = pcm16Buffer.toString("base64")
		const audioEvent: RealtimeAudioAppendEvent = {
			type: "input_audio_buffer.append",
			audio: base64Audio,
		}

		try {
			this.ws.send(JSON.stringify(audioEvent))
			this.audioChunksSent++
		} catch (error) {
			console.error("🎙️ [RealtimeApiClient] Failed to send audio chunk:", error)
			this.emit("error", new Error(`Failed to send audio chunk: ${error}`))
		}
	}

	/**
	 * Flush pending audio chunks after session configuration
	 */
	private flushPendingAudioChunks(): void {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.sessionConfigured) {
			return
		}

		for (const base64Audio of this.pendingAudioChunks) {
			const audioEvent: RealtimeAudioAppendEvent = {
				type: "input_audio_buffer.append",
				audio: base64Audio,
			}

			try {
				this.ws.send(JSON.stringify(audioEvent))
			} catch (error) {
				this.emit("error", new Error(`Failed to send pending audio chunk: ${error}`))
			}
		}

		this.pendingAudioChunks = []
	}

	/**
	 * Schedule reconnection attempt
	 */
	private scheduleReconnect(): void {
		if (this.reconnectTimeout) {
			return
		}

		this.reconnectAttempts++
		this.emit("reconnecting", this.reconnectAttempts)

		this.reconnectTimeout = setTimeout(async () => {
			this.reconnectTimeout = null

			try {
				await this.connect()
			} catch (error) {
				this.emit("error", new Error(`Reconnection attempt ${this.reconnectAttempts} failed: ${error}`))

				// Schedule next attempt if not exceeded max
				if (this.reconnectAttempts < this.config.maxReconnectAttempts) {
					this.scheduleReconnect()
				}
			}
		}, this.config.reconnectDelayMs)
	}

	/**
	 * Disconnect from the WebSocket
	 */
	async disconnect(): Promise<void> {
		this.isClosing = true

		// Clear reconnection timeout
		if (this.reconnectTimeout) {
			clearTimeout(this.reconnectTimeout)
			this.reconnectTimeout = null
		}

		// Close WebSocket
		if (this.ws) {
			this.ws.close(1000, "Client disconnect")
			this.ws = null
		}

		this.sessionConfigured = false
		this.pendingAudioChunks = []
		this.reconnectAttempts = 0
	}

	/**
	 * Check if client is connected
	 */
	isConnected(): boolean {
		return this.ws !== null && this.ws.readyState === WebSocket.OPEN && this.sessionConfigured
	}

	/**
	 * Get current connection state
	 */
	getConnectionState(): "connecting" | "connected" | "disconnected" | "reconnecting" {
		if (this.isConnecting) return "connecting"
		if (this.reconnectAttempts > 0) return "reconnecting"
		if (this.ws && this.ws.readyState === WebSocket.OPEN) return "connected"
		return "disconnected"
	}

	/**
	 * Get current configuration values
	 */
	getConfig(): Readonly<Required<Omit<RealtimeTranscriptionConfig, "prompt">> & { prompt?: string }> {
		return { ...this.config }
	}
}
