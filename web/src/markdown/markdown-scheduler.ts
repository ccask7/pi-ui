/** Coalesced scheduling helpers for deferred Markdown/progressive work. */

type IdleHandle = { kind: "idle"; id: number } | { kind: "timeout"; id: ReturnType<typeof setTimeout> };

export function scheduleIdle(fn: () => void, timeoutMs = 200): () => void {
	let cancelled = false;
	let handle: IdleHandle | null = null;
	const run = () => {
		if (cancelled) return;
		cancelled = true;
		fn();
	};
	const ric = (
		globalThis as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }
	).requestIdleCallback;
	if (typeof ric === "function") {
		handle = { kind: "idle", id: ric(run, { timeout: timeoutMs }) };
	} else {
		handle = { kind: "timeout", id: setTimeout(run, 0) };
	}
	return () => {
		if (cancelled) return;
		cancelled = true;
		if (!handle) return;
		if (handle.kind === "idle") {
			const cic = (globalThis as unknown as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;
			try {
				cic?.(handle.id);
			} catch {
				/* ignore */
			}
		} else {
			clearTimeout(handle.id);
		}
	};
}

export function scheduleFrame(fn: () => void): () => void {
	let cancelled = false;
	const run = () => {
		if (cancelled) return;
		cancelled = true;
		fn();
	};
	const id = typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : setTimeout(run, 16);
	return () => {
		if (cancelled) return;
		cancelled = true;
		if (typeof requestAnimationFrame === "function") cancelAnimationFrame(id as number);
		else clearTimeout(id as ReturnType<typeof setTimeout>);
	};
}
