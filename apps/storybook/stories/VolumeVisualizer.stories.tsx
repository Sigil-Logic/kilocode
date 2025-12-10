import type { Meta, StoryObj } from "@storybook/react-vite"
import { VolumeVisualizer } from "@/components/chat/VolumeVisualizer"
import { useEffect, useState } from "react"

const meta = {
	title: "Components/VolumeVisualizer",
	component: VolumeVisualizer,
	parameters: {
		layout: "centered",
	},
	argTypes: {
		volume: {
			control: { type: "range", min: 0, max: 1, step: 0.01 },
			description: "Volume level from 0 to 1",
		},
		isActive: {
			control: "boolean",
			description: "Whether recording is active (affects color)",
		},
	},
} satisfies Meta<typeof VolumeVisualizer>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
	args: {
		volume: 0.5,
		isActive: true,
	},
}

export const Inactive: Story = {
	args: {
		volume: 0.3,
		isActive: false,
	},
}

/**
 * Animated demo that simulates real-time volume changes
 */
export const AnimatedDemo: Story = {
	parameters: {
		chromatic: { disableSnapshot: true },
	},
	render: (args) => {
		const [volume, setVolume] = useState(0)

		useEffect(() => {
			let time = 0
			const interval = setInterval(() => {
				time += 0.1
				// Simulate varying volume with sine wave + randomness
				const baseVolume = (Math.sin(time) + 1) / 2 // 0 to 1
				const randomness = Math.random() * 0.3
				const newVolume = Math.max(0, Math.min(1, baseVolume + randomness))
				setVolume(newVolume)
			}, 50) // Update every 50ms (~20 times per second)

			return () => clearInterval(interval)
		}, [])

		return <VolumeVisualizer {...args} volume={volume} />
	},
	args: {
		volume: 0,
		isActive: true,
	},
}
