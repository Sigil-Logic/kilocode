// kilocode_change - new file: STT message handlers (replaces speechMessageHandlers.ts)
import type { ClineProvider } from "./ClineProvider"
import type { STTCommand } from "../../shared/sttContract"
import { STTService } from "../../services/stt"
import { STTEventEmitter } from "../../services/stt/types"
import { getOpenAiApiKey } from "../../services/transcription/utils/getOpenAiCredentials"
import { VisibleCodeTracker } from "../../services/ghost/context/VisibleCodeTracker"
import { extractCodeGlossary, formatGlossaryAsPrompt } from "../../services/stt/context/codeGlossaryExtractor"

/**
 * Glossary update interval
 */
const GLOSSARY_UPDATE_INTERVAL_MS = 3000

/**
 * Map of ClineProvider -> STTService
 * WeakMap ensures cleanup when ClineProvider is garbage collected
 */
const servicesByProviderRef = new WeakMap<ClineProvider, STTService>()
const glossaryTimersByProviderRef = new WeakMap<ClineProvider, NodeJS.Timeout>()

/**
 * Get or create STT service for a provider
 */
function getService(clineProvider: ClineProvider): STTService {
	let service = servicesByProviderRef.get(clineProvider)

	if (!service) {
		const emitter: STTEventEmitter = {
			onStarted: (sessionId: string) => {
				clineProvider.postMessageToWebview({
					type: "stt:started",
					sessionId,
				})
			},

			onTranscript: (text: string, isFinal: boolean) => {
				const sessionId = service?.getSessionId() || ""
				// console.log(`🎙️ [sttHandlers] onTranscript: text="${text}", isFinal=${isFinal}, sessionId=${sessionId}`)
				clineProvider.postMessageToWebview({
					type: "stt:transcript",
					sessionId,
					text,
					isFinal,
				})
			},

			onVolume: (level: number) => {
				const sessionId = service?.getSessionId() || ""
				clineProvider.postMessageToWebview({
					type: "stt:volume",
					sessionId,
					level,
				})
			},

			onStopped: (reason, text, error) => {
				const sessionId = service?.getSessionId() || ""
				clineProvider.postMessageToWebview({
					type: "stt:stopped",
					sessionId,
					reason,
					text,
					error,
				})
			},
		}

		service = new STTService(emitter, clineProvider.providerSettingsManager)
		servicesByProviderRef.set(clineProvider, service)
	}

	return service
}

/**
 * Update code glossary and send to STT service
 */
async function updateGlossary(clineProvider: ClineProvider, service: STTService): Promise<void> {
	try {
		const currentTask = clineProvider.getCurrentTask()
		const visibleCodeTracker = new VisibleCodeTracker(clineProvider.cwd, currentTask?.rooIgnoreController ?? null)

		const visibleCode = await visibleCodeTracker.captureVisibleCode()
		const glossary = extractCodeGlossary(visibleCode)
		const prompt = formatGlossaryAsPrompt(glossary)

		service.updatePrompt(prompt || "")
	} catch (error) {
		// Glossary update failures are non-critical - continue recording
	}
}

/**
 * Setup timer to periodically update glossary while recording
 */
function setupGlossaryUpdater(clineProvider: ClineProvider, service: STTService): void {
	const existingTimer = glossaryTimersByProviderRef.get(clineProvider)
	if (existingTimer) {
		clearInterval(existingTimer)
	}

	const timer = setInterval(async () => {
		if (!service.isActive()) {
			clearInterval(timer)
			glossaryTimersByProviderRef.delete(clineProvider)
			return
		}
		await updateGlossary(clineProvider, service)
	}, GLOSSARY_UPDATE_INTERVAL_MS)

	glossaryTimersByProviderRef.set(clineProvider, timer)
}

function cleanupGlossaryUpdater(clineProvider: ClineProvider): void {
	const timer = glossaryTimersByProviderRef.get(clineProvider)
	if (timer) {
		clearInterval(timer)
		glossaryTimersByProviderRef.delete(clineProvider)
	}
}

/**
 * Handle stt:start command
 */
export async function handleSTTStart(clineProvider: ClineProvider, language?: string): Promise<void> {
	const service = getService(clineProvider)

	const apiKey = await getOpenAiApiKey(clineProvider.providerSettingsManager)
	if (!apiKey) {
		clineProvider.postMessageToWebview({
			type: "stt:stopped",
			sessionId: "",
			reason: "error",
			error: "OpenAI API key not configured. Please add an OpenAI provider in settings.",
		})
		return
	}

	let prompt: string | undefined

	try {
		const currentTask = clineProvider.getCurrentTask()
		const visibleCodeTracker = new VisibleCodeTracker(clineProvider.cwd, currentTask?.rooIgnoreController ?? null)

		const visibleCode = await visibleCodeTracker.captureVisibleCode()
		const glossary = extractCodeGlossary(visibleCode)
		prompt = formatGlossaryAsPrompt(glossary)
	} catch (_error) {}

	try {
		await service.start({ apiKey, prompt }, language)
		setupGlossaryUpdater(clineProvider, service)
	} catch (error) {
		console.error("Failed to start STT service:", error)
	}
}

/**
 * Handle stt:stop command
 */
export async function handleSTTStop(clineProvider: ClineProvider): Promise<void> {
	const service = getService(clineProvider)
	cleanupGlossaryUpdater(clineProvider)
	await service.stop()
}

/**
 * Handle stt:cancel command
 */
export async function handleSTTCancel(clineProvider: ClineProvider): Promise<void> {
	const service = getService(clineProvider)
	cleanupGlossaryUpdater(clineProvider)
	service.cancel()
}

/**
 * Unified handler for all STT commands
 */
export async function handleSTTCommand(clineProvider: ClineProvider, command: STTCommand): Promise<void> {
	switch (command.type) {
		case "stt:start":
			await handleSTTStart(clineProvider, command.language)
			break
		case "stt:stop":
			await handleSTTStop(clineProvider)
			break
		case "stt:cancel":
			await handleSTTCancel(clineProvider)
			break
	}
}
