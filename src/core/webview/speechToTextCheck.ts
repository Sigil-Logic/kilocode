// kilocode_change - new file: Voice transcription availability check (extracted from ClineProvider)
import type { ProviderSettingsManager } from "../config/ProviderSettingsManager"
import type { RooCodeSettings } from "@roo-code/types"
import { experimentDefault } from "../../shared/experiments"

/**
 * Check if voice transcription is fully configured and available
 *
 * Checks:
 * 1. Voice transcription experiment is enabled
 * 2. OpenAI API key is configured
 * 3. FFmpeg is installed and available
 *
 * @param providerSettingsManager - Provider settings manager for API configuration
 * @param experiments - Experiment settings (defaults to experimentDefault if not provided)
 * @returns Promise<boolean> - true if voice transcription is available
 */
export async function checkSpeechToTextAvailable(
	providerSettingsManager: ProviderSettingsManager,
	experiments?: RooCodeSettings["experiments"],
): Promise<boolean> {
	try {
		const experimentsMap = experiments ?? experimentDefault
		const isExperimentEnabled = experimentsMap.speechToText ?? false
		if (!isExperimentEnabled) {
			return false
		}

		const { getOpenAiApiKey } = await import("../../services/transcription/utils/getOpenAiCredentials")
		const hasApiKey = !!(await getOpenAiApiKey(providerSettingsManager))

		if (!hasApiKey) {
			return false
		}

		const { checkFFmpegAvailability } = await import("../../services/transcription/transcriptionConfig")
		const ffmpegResult = await checkFFmpegAvailability()
		const hasFfmpeg = ffmpegResult.available

		return hasFfmpeg
	} catch (error) {
		return false
	}
}
