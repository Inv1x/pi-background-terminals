export function messageRenderOptions(expanded: boolean, outputPad: number) {
	// Pi 1.8 injects keybinding hints into custom message renderers.
	return {
		expanded,
		outputPad,
		keyText: (key: string) => key,
		keyHint: (key: string, description: string) => `${key} ${description}`,
	};
}
