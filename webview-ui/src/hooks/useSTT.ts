// kilocode_change - new file: React hook for STT (Speech-to-Text) functionality
import { useState, useEffect, useCallback, useRef } from "react"
import { vscode } from "../utils/vscode"

export interface UseSTTOptions {
	/** Called when recording completes with final text */
	onComplete?: (text: string) => void
	/** Called on error */
	onError?: (error: string) => void
}

export interface UseSTTReturn {
	/** Whether currently recording */
	isRecording: boolean
	/** Current transcript text (updates live) */
	transcript: string
	/** Whether transcript is still being updated */
	isPartial: boolean
	/** Current volume level 0-1 */
	volume: number
	/** Start recording */
	start: (language?: string) => void
	/** Stop recording and finalize */
	stop: () => void
	/** Cancel recording and discard */
	cancel: () => void
}

/**
 * Hook for Speech-to-Text functionality
 *
 * Usage:
 * ```tsx
 * const { isRecording, transcript, start, stop } = useSTT({
 *   onComplete: (text) => {
 *     setInputValue(prev => prev + " " + text)
 *   }
 * })
 * ```
 */
export function useSTT(options: UseSTTOptions = {}): UseSTTReturn {
	const { onComplete, onError } = options

	const [isRecording, setIsRecording] = useState(false)
	const [transcript, setTranscript] = useState("")
	const [isPartial, setIsPartial] = useState(false)
	const [volume, setVolume] = useState(0)

	// Track session to ignore stale events
	const sessionIdRef = useRef<string | null>(null)
	// Track timeout for cleanup
	const transcriptTimeoutRef = useRef<NodeJS.Timeout | null>(null)

	useEffect(() => {
		const handler = (event: MessageEvent) => {
			const msg = event.data

			// Only handle STT events
			if (!msg.type?.startsWith("stt:")) return

			switch (msg.type) {
				case "stt:started":
					sessionIdRef.current = msg.sessionId
					setIsRecording(true)
					setTranscript("")
					setIsPartial(true)
					break

				case "stt:transcript":
					// Ignore events from old sessions
					if (msg.sessionId !== sessionIdRef.current) return
					setTranscript(msg.text)
					setIsPartial(!msg.isFinal)
					break

				case "stt:volume":
					if (msg.sessionId !== sessionIdRef.current) return
					setVolume(msg.level)
					break

				case "stt:stopped":
					if (msg.sessionId !== sessionIdRef.current) return

					setIsRecording(false)
					setVolume(0)
					setIsPartial(false)

					if (msg.reason === "completed" && msg.text) {
						onComplete?.(msg.text)
					} else if (msg.reason === "error" && msg.error) {
						onError?.(msg.error)
					}

					// Clear transcript after a short delay (for UI feedback)
					transcriptTimeoutRef.current = setTimeout(() => {
						setTranscript("")
						transcriptTimeoutRef.current = null
					}, 100)
					sessionIdRef.current = null
					break
			}
		}

		window.addEventListener("message", handler)
		return () => {
			window.removeEventListener("message", handler)
			if (transcriptTimeoutRef.current) {
				clearTimeout(transcriptTimeoutRef.current)
			}
		}
	}, [onComplete, onError])

	const start = useCallback((language?: string) => {
		vscode.postMessage({ type: "stt:start", language })
	}, [])

	const stop = useCallback(() => {
		vscode.postMessage({ type: "stt:stop" })
	}, [])

	const cancel = useCallback(() => {
		vscode.postMessage({ type: "stt:cancel" })
	}, [])

	return {
		isRecording,
		transcript,
		isPartial,
		volume,
		start,
		stop,
		cancel,
	}
}
