// kilocode_change - new file: STT service type definitions

/**
 * Configuration passed to STT provider
 */
export interface STTProviderConfig {
	apiKey?: string
	language?: string
	prompt?: string // Code glossary/context for better accuracy
}

/**
 * Callbacks providers use to emit events
 * This is the bridge between provider internals and the WebView event system
 */
export interface STTEventEmitter {
	onStarted: (sessionId: string) => void
	onTranscript: (text: string, isFinal: boolean) => void
	onVolume: (level: number) => void
	onStopped: (reason: "completed" | "cancelled" | "error", text?: string, error?: string) => void
}

/**
 * Internal state tracking for providers
 */
export interface STTSessionState {
	sessionId: string
	isRecording: boolean
	language?: string
}
