import {
	getAgentDir,
	SettingsManager,
	type ExtensionAPI,
	type ExtensionContext,
	type ModelSelectEvent,
} from "@earendil-works/pi-coding-agent";

export default function rememberModel(pi: ExtensionAPI) {
	pi.on("model_select", async (event: ModelSelectEvent, ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return;
		if (event.source !== "set" && event.source !== "cycle") return;

		const provider = typeof event.model?.provider === "string" ? event.model.provider.trim() : "";
		const modelId = typeof event.model?.id === "string" ? event.model.id.trim() : "";
		if (!provider || !modelId) return;

		try {
			const settings = SettingsManager.create(ctx.cwd || process.cwd(), getAgentDir());
			if (settings.getDefaultProvider() === provider && settings.getDefaultModel() === modelId) {
				return;
			}

			settings.setDefaultModelAndProvider(provider, modelId);

			const enabledModels = settings.getEnabledModels();
			if (enabledModels && enabledModels.length > 0) {
				const modelRef = `${provider}/${modelId}`;
				const alreadyCovered = enabledModels.some(
					(pattern) => pattern.includes("*") || pattern.toLowerCase() === modelRef.toLowerCase(),
				);
				if (!alreadyCovered) {
					settings.setEnabledModels([...enabledModels, modelRef]);
				}
			}

			await settings.flush();
		} catch {
			// Best-effort persistence: never break interactive model switching.
		}
	});
}
