// kilocode_change - new file: OpenAI Realtime API provider using existing implementation
import { STTProviderConfig, STTEventEmitter, STTSessionState } from "../types"
import { RealtimeWhisperService } from "../../transcription/services/RealtimeWhisperService"
import { ProviderSettingsManager } from "../../../core/config/ProviderSettingsManager"
import { TranscriptionServiceConfig, ProgressiveResult } from "../../transcription/types"

/**
 * OpenAI Realtime API provider
 * Wraps the existing RealtimeWhisperService implementation
 * Uses WebSocket for true streaming transcription with ~100-300ms latency
 */
export class OpenAIRealtimeProvider {
	private config: STTProviderConfig
	private emitter: STTEventEmitter
	private state: STTSessionState | null = null
	private service: RealtimeWhisperService | null = null
	private providerSettingsManager: ProviderSettingsManager

	constructor(config: STTProviderConfig, emitter: STTEventEmitter, providerSettingsManager: ProviderSettingsManager) {
		this.config = config
		this.emitter = emitter
		this.providerSettingsManager = providerSettingsManager
	}

	async start(sessionId: string, language?: string): Promise<void> {
		this.state = {
			sessionId,
			isRecording: false,
			language,
		}

		try {
			const serviceConfig: TranscriptionServiceConfig = {
				apiKey: this.config.apiKey || "",
				language: language || this.config.language || "en",
				prompt: this.config.prompt, // Pass code glossary prompt
			}

			this.service = new RealtimeWhisperService(serviceConfig, this.providerSettingsManager)
			this.service.on("progressiveUpdate", this.progressiveUpdateListener)
			this.service.on("error", this.errorListener)

			await this.service.start()

			if (this.state) {
				this.state.isRecording = true
			}
			this.emitter.onStarted(sessionId)
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : "Failed to start"
			this.emitter.onStopped("error", undefined, errorMessage)
			this.state = null
			throw error
		}
	}

	async stop(): Promise<string> {
		if (!this.service || !this.state) {
			return ""
		}

		try {
			const finalText = await this.service.stop()
			this.state = null

			this.emitter.onStopped("completed", finalText)
			return finalText
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : "Failed to stop"
			this.emitter.onStopped("error", undefined, errorMessage)
			this.state = null
			return ""
		}
	}

	cancel(): void {
		if (!this.service) {
			return
		}

		try {
			this.service.stop().catch(() => {}) // Ignore during cancel
			this.state = null

			this.emitter.onStopped("cancelled")
		} catch (_error) {} // Ignore
	}

	dispose(): void {
		if (this.service) {
			this.service.off("progressiveUpdate", this.progressiveUpdateListener)
			this.service.off("error", this.errorListener)

			this.service.dispose().catch(() => {}) // Ignore
			this.service = null
		}
		this.state = null
	}

	isRecording(): boolean {
		return this.state?.isRecording ?? false
	}

	/**
	 * Update the transcription prompt dynamically during recording
	 * @param prompt New code glossary prompt
	 */
	updatePrompt(prompt: string): void {
		if (this.service) {
			this.service.updatePrompt(prompt)
		}
	}

	private progressiveUpdateListener = (result: ProgressiveResult) => {
		this.emitter.onTranscript(result.text, !result.isInterim)
	}

	private errorListener = (error: Error) => {
		this.emitter.onStopped("error", undefined, error.message)
		this.state = null
	}
}
