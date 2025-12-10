// kilocode_change - new file: FFmpeg availability check
import * as os from "os"

/**
 * Check if FFmpeg is available on the system
 */
export async function checkFFmpegAvailability(): Promise<{ available: boolean; path?: string; error?: string }> {
	const platform = os.platform()
	const command = "ffmpeg"

	// Platform-specific fallback paths
	const fallbackPaths: Record<string, string[]> = {
		darwin: ["/usr/local/bin/ffmpeg", "/opt/homebrew/bin/ffmpeg"],
		linux: ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/snap/bin/ffmpeg"],
		win32: [
			"C:\\ffmpeg\\bin\\ffmpeg.exe",
			"C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe",
			"C:\\Program Files (x86)\\ffmpeg\\bin\\ffmpeg.exe",
		],
	}

	try {
		const { execSync } = await import("child_process")
		execSync(`${command} -version`, { stdio: "ignore" })
		return { available: true, path: command }
	} catch {
		// Check fallback paths for this platform
		for (const fallbackPath of fallbackPaths[platform] || []) {
			try {
				const { execSync } = await import("child_process")
				execSync(`"${fallbackPath}" -version`, { stdio: "ignore" })
				return { available: true, path: fallbackPath }
			} catch {
				continue
			}
		}
	}

	return {
		available: false,
		error: `FFmpeg not found. Please install FFmpeg to use voice transcription.`,
	}
}
