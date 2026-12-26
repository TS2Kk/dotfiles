// Truncation can insert SGR resets before the ellipsis and trailing padding.
export function paintRow(line: string, background: string): string {
	return background + line.replace(/\x1b\[(?:0|49)?m/g, (reset) => reset + background) + "\x1b[49m";
}
