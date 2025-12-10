// kilocode_change - new file: Main STT service - manages OpenAI Realtime provider lifecycle
import { OpenAIRealtimeProvider } from "./providers/OpenAIRealtimeProvider"
import { STTProviderConfig, STTEventEmitter } from "./types"
import { ProviderSettingsManager } from "../../core/config/ProviderSettingsManager"

/**
 * Main STT service - manages OpenAI Realtime provider lifecycle
 * One instance per ClineProvider (WebView)
 */
export class STTService {
	private provider: OpenAIRealtimeProvider | null = null
	private sessionId: string | null = null
	private readonly emitter: STTEventEmitter
	private readonly providerSettingsManager: ProviderSettingsManager

	constructor(emitter: STTEventEmitter, providerSettingsManager: ProviderSettingsManager) {
		this.emitter = emitter
		this.providerSettingsManager = providerSettingsManager
	}

	async start(config: STTProviderConfig, language?: string): Promise<void> {
		this.provider?.cancel()
		this.provider?.dispose()

		this.sessionId = `stt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
		this.provider = new OpenAIRealtimeProvider(config, this.emitter, this.providerSettingsManager)

		await this.provider.start(this.sessionId, language)
	}

	async stop(): Promise<string> {
		if (!this.provider) {
			return ""
		}

		const text = await this.provider.stop()
		this.cleanup()
		return text
	}

	cancel(): void {
		if (!this.provider) {
			return
		}

		this.provider.cancel()
		this.cleanup()
	}

	getSessionId(): string | null {
		return this.sessionId
	}

	isActive(): boolean {
		return this.provider !== null && this.provider.isRecording()
	}

	updatePrompt(prompt: string): void {
		this.provider?.updatePrompt(prompt)
	}

	private cleanup(): void {
		this.provider?.dispose()
		this.provider = null
		this.sessionId = null
	}
}
