// kilocode_change - new file: FFmpeg-based PCM16 audio capture for OpenAI Realtime API
import { EventEmitter } from "events"
import { spawn, ChildProcess } from "child_process"
import * as os from "os"

/**
 * FFmpegCaptureService - Captures audio in PCM16 format using FFmpeg for streaming to OpenAI Realtime API
 *
 * Key features:
 * - Outputs PCM16 to stdout (not WebM files)
 * - Sample rate: 24kHz (required by Realtime API)
 * - Continuous streaming (not segmented chunks)
 * - Event-driven Buffer emission for WebSocket transmission
 *
 * Architecture:
 * Microphone → FFmpeg (PCM16) → stdout → Buffer events → WebSocket client
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class FFmpegCaptureService extends EventEmitter {
	private ffmpegProcess: ChildProcess | null = null
	private isCapturing: boolean = false
	private platform: string
	private captureStartTime: number = 0
	private audioChunkCount: number = 0

	constructor() {
		super()
		this.platform = os.platform()
	}

	/**
	 * Start capturing audio in PCM16 format
	 * Emits 'audioData' events with Buffer chunks ready for WebSocket transmission
	 */
	async start(): Promise<void> {
		if (this.isCapturing) {
			throw new Error("Audio capture already in progress")
		}

		try {
			const args = this.buildFFmpegArgs()

			// Spawn FFmpeg process
			this.ffmpegProcess = spawn("ffmpeg", args, {
				stdio: ["ignore", "pipe", "pipe"],
			})

			this.isCapturing = true
			this.captureStartTime = Date.now()
			this.audioChunkCount = 0

			// Stream PCM16 data from stdout
			this.ffmpegProcess.stdout?.on("data", (buffer: Buffer) => {
				if (this.isCapturing) {
					this.audioChunkCount++

					this.emit("audioData", buffer)
				}
			})

			// Handle FFmpeg stderr (logging and errors)
			this.ffmpegProcess.stderr?.on("data", (data: Buffer) => {
				const message = data.toString()
				// Log FFmpeg output for debugging (not emitted as errors unless critical)
				if (message.includes("Error") || message.includes("Cannot")) {
					console.error("[RealtimeAudioCapture] FFmpeg error:", message)
					this.emit("error", new Error(`FFmpeg error: ${message}`))
				}
			})

			// Handle process errors
			this.ffmpegProcess.on("error", (error: Error) => {
				console.error("[RealtimeAudioCapture] Process error:", error)
				this.emit("error", error)
				this.cleanup()
			})

			// Handle process exit
			this.ffmpegProcess.on("exit", (code: number | null, signal: string | null) => {
				if (code !== null && code !== 0 && this.isCapturing) {
					const error = new Error(`FFmpeg exited with code ${code}${signal ? ` (signal: ${signal})` : ""}`)
					console.error("[RealtimeAudioCapture] Process exit:", error)
					this.emit("error", error)
				}
				this.cleanup()
			})

			this.emit("ready")
		} catch (error) {
			this.cleanup()
			throw error
		}
	}

	/**
	 * Stop capturing audio and clean up resources
	 */
	async stop(): Promise<void> {
		if (!this.isCapturing) {
			return
		}

		this.isCapturing = false

		if (this.ffmpegProcess) {
			return new Promise<void>((resolve) => {
				if (!this.ffmpegProcess) {
					resolve()
					return
				}

				// Set up cleanup timeout
				const timeout = setTimeout(() => {
					if (this.ffmpegProcess && !this.ffmpegProcess.killed) {
						this.ffmpegProcess.kill("SIGKILL")
					}
					this.cleanup()
					resolve()
				}, 2000)

				// Listen for process exit
				this.ffmpegProcess.once("exit", () => {
					clearTimeout(timeout)
					this.cleanup()
					resolve()
				})

				// Send SIGTERM for graceful shutdown
				this.ffmpegProcess.kill("SIGTERM")
			})
		}
	}

	/**
	 * Get capture duration in milliseconds
	 */
	getCaptureDuration(): number {
		if (!this.isCapturing) {
			return 0
		}
		return Date.now() - this.captureStartTime
	}

	/**
	 * Check if currently capturing
	 */
	isActive(): boolean {
		return this.isCapturing
	}

	/**
	 * Build platform-specific FFmpeg arguments for PCM16 streaming
	 */
	private buildFFmpegArgs(): string[] {
		const baseArgs = this.getPlatformInputArgs()

		// PCM16 output configuration (required by OpenAI Realtime API)
		const outputArgs = [
			"-acodec",
			"pcm_s16le", // PCM16 format
			"-ar",
			"24000", // 24kHz sample rate (Realtime API requirement)
			"-ac",
			"1", // Mono
			"-f",
			"s16le", // Raw PCM16 format
			"-", // Output to stdout
		]

		return [...baseArgs, ...outputArgs]
	}

	/**
	 * Get platform-specific audio input arguments
	 */
	private getPlatformInputArgs(): string[] {
		switch (this.platform) {
			case "darwin": // macOS
				return ["-f", "avfoundation", "-i", ":default"]

			case "linux":
				// Try pulse first, fallback to alsa
				return ["-f", "pulse", "-i", "default"]

			case "win32": // Windows
				return ["-f", "dshow", "-i", "audio=default"]

			default:
				throw new Error(`Unsupported platform: ${this.platform}`)
		}
	}

	/**
	 * Clean up resources
	 */
	private cleanup(): void {
		this.isCapturing = false

		if (this.ffmpegProcess) {
			// Remove all listeners to prevent memory leaks
			this.ffmpegProcess.stdout?.removeAllListeners()
			this.ffmpegProcess.stderr?.removeAllListeners()
			this.ffmpegProcess.removeAllListeners()

			// Ensure process is terminated
			if (!this.ffmpegProcess.killed) {
				this.ffmpegProcess.kill("SIGKILL")
			}

			this.ffmpegProcess = null
		}

		this.emit("stopped")
	}
}

/**
 * Event interface for FFmpegCaptureService
 */
export interface FFmpegCaptureServiceEvents {
	ready: () => void
	audioData: (buffer: Buffer) => void
	error: (error: Error) => void
	stopped: () => void
}

// Type-safe event emitter interface
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export interface FFmpegCaptureService {
	on<K extends keyof FFmpegCaptureServiceEvents>(event: K, listener: FFmpegCaptureServiceEvents[K]): this

	off<K extends keyof FFmpegCaptureServiceEvents>(event: K, listener: FFmpegCaptureServiceEvents[K]): this

	emit<K extends keyof FFmpegCaptureServiceEvents>(
		event: K,
		...args: Parameters<FFmpegCaptureServiceEvents[K]>
	): boolean
}
