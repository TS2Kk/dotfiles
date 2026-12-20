import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerAskQuestionUI from "./ui/ask-question/index.ts";
import registerFilterOutputUI from "./ui/filter-output/index.ts";

/**
 * Registers the optional native/RPC UI adapters for the vendored yaocccc/pi
 * capability modules (`ask-question` and `filter-output`). The capability
 * entrypoints themselves are auto-discovered by Pi at top-level directories.
 */
export default function yaoccccUiExtension(pi: ExtensionAPI): void {
	registerAskQuestionUI(pi);
	registerFilterOutputUI(pi);
}
